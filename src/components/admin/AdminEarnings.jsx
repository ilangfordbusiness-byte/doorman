// What DoorMan keeps from ticket sales, on the admin page: platform fees
// minus Stripe's processing fees (destination charges put Stripe's fee on our
// balance). The figures come from admin_event_fees / admin_dashboard_metrics;
// Stripe's fee per order is fetched by adminEvents (sync_stripe_fees), which
// useStripeFeeSync runs in the background when the page opens. Where Stripe
// has no figure, the database estimates it at 1.5% + 20p.
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import moment from "moment";
import { api } from "@/api/data";
import { formatMoney } from "@/lib/money";

// One sync at a time for the whole page (Dashboard and Events both ask).
let running = null;

async function syncAll() {
  let updated = 0;
  let before = null;
  // A batch per call, walking to older orders, at most 50 calls (2000 orders)
  // per visit; the next visit carries on.
  for (let i = 0; i < 50; i++) {
    const r = await api.admin.syncStripeFees({ before });
    updated += r?.updated || 0;
    before = r?.next_before || null;
    if (!before) break;
  }
  return updated;
}

// Fetches missing Stripe fees once, then calls onUpdated if any came in so the
// caller can reload its figures. Errors are ignored: the figures then show
// the orders still waiting for Stripe.
export function useStripeFeeSync(onUpdated) {
  const cb = useRef(onUpdated);
  cb.current = onUpdated;
  useEffect(() => {
    let active = true;
    running ??= syncAll().catch((e) => { console.warn("Stripe fee sync", e); return 0; }).finally(() => { running = null; });
    running.then((n) => { if (active && n > 0) cb.current?.(); });
    return () => { active = false; };
  }, []);
}

// Orders whose Stripe fee is an estimate. Older servers send only
// stripe_pending; use it then.
export function estimatedCount(row) {
  return row?.stripe_estimated ?? row?.stripe_pending ?? 0;
}

export function estimatedNote(n) {
  if (!n) return null;
  return `Stripe has no fee on record for ${n} order${n === 1 ? "" : "s"}, so ${n === 1 ? "its" : "their"} Stripe fee is estimated at 1.5% + 20p.`;
}

// Dashboard: the events that kept the most.
export function TopEarningEvents({ reloadKey = 0 }) {
  const [rows, setRows] = useState(null);
  useEffect(() => {
    let active = true;
    api.admin.eventFees({ limit: 10 })
      .then((r) => { if (active) setRows(r); })
      .catch((e) => { console.error(e); if (active) setRows([]); });
    return () => { active = false; };
  }, [reloadKey]);

  return (
    <div className="bg-card rounded-xl border border-border p-4 mt-3">
      <p className="text-sm font-semibold">Top events by what we keep</p>
      <p className="text-xs text-muted-foreground mt-0.5">Platform fees minus Stripe&apos;s fees (1.5% + 20p where Stripe has no figure), from paid orders.</p>
      {rows === null ? (
        <p className="text-xs text-muted-foreground mt-3">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-xs text-muted-foreground mt-3">No paid orders yet.</p>
      ) : (
        <div className="mt-3 divide-y divide-border">
          {rows.map((r, i) => (
            <Link key={`${r.event_id}-${r.currency}`} to={`/event/${r.event_id}`}
              className="flex items-center gap-3 py-2.5 hover:bg-secondary/30 -mx-2 px-2 rounded-lg transition-colors">
              <span className="w-5 text-xs text-muted-foreground tabular-nums">{i + 1}</span>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium truncate">{r.title || "Untitled"}</p>
                <p className="text-xs text-muted-foreground">
                  {r.date ? moment(r.date).format("MMM D, YYYY") : "—"} · {r.tickets} ticket{r.tickets === 1 ? "" : "s"}
                </p>
              </div>
              <EarningsFigures row={r} />
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

// What one event kept in one currency, with the sum behind it. row: a row
// from admin_event_fees.
export function EarningsFigures({ row }) {
  return (
    <div className="text-right shrink-0">
      <p className="text-sm font-bold text-emerald-300 tabular-nums">{formatMoney(row.kept_minor, row.currency)}</p>
      <p className="text-[10px] text-muted-foreground tabular-nums">
        {formatMoney(row.fees_minor, row.currency)} fees − {formatMoney(row.stripe_fee_minor, row.currency)} Stripe
        {estimatedCount(row) > 0 && <span className="text-amber-300/90"> · {estimatedCount(row)} estimated</span>}
      </p>
    </div>
  );
}

// Events list: what each event on the page kept, keyed by event id.
export function useEventEarnings(events) {
  const [byEvent, setByEvent] = useState({});
  const [reload, setReload] = useState(0);
  const ids = events.map((e) => e.id).join(",");
  useStripeFeeSync(() => setReload((n) => n + 1));
  useEffect(() => {
    if (!ids) { setByEvent({}); return undefined; }
    let active = true;
    api.admin.eventFees({ eventIds: ids.split(",") })
      .then((rows) => {
        if (!active) return;
        const map = {};
        for (const r of rows) (map[r.event_id] ??= []).push(r);
        setByEvent(map);
      })
      .catch((e) => console.error(e));
    return () => { active = false; };
  }, [ids, reload]);
  return byEvent;
}
