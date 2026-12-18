import { useState } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, Check, Clock, Eye, EyeOff, Pencil, Plus, ScanLine, Trash2, X, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import TierPriceWarning from "@/components/TierPriceWarning";
import { formatReleaseAt, localInputToReleaseAt } from "@/lib/tiers";

// The tickets of a new event, before it exists. Every event starts from one
// blank ticket; nothing is suggested. Each ticket is a draft:
//   { key, name, price, quantity, description, door_only,
//     after   — goes on sale when the ticket above it sells out
//     at      — datetime-local: on sale at this time (with `after`: or at this
//               time, whichever comes first)
//     ends    — keys of tickets that stop selling when this one goes on sale
//     stopAt  — datetime-local: stops selling at this time
//     hide    — guests don't see it until it goes on sale }
// CreateEvent saves them on publish (saveDraftTickets below).

let nextKey = 1;
export function blankTicket() {
  return { key: `t${nextKey++}`, name: "", price: "", quantity: "", description: "", door_only: false, after: false, at: "", ends: [], stopAt: "", hide: false };
}

export const ticketComplete = (t) => !!t.name.trim() && t.price !== "" && t.quantity !== "" && Number(t.quantity) > 0;
// On sale the moment the event is published: no wait and no time set.
const atLaunch = (t) => !t.after && !t.at;
const shortTime = (local) => (local ? formatReleaseAt(localInputToReleaseAt(local)) : "");

// Create the tickets of a new event in order, then the "end these" rules (they
// can point at any ticket, so every id must exist first). A ticket that waits
// for one that failed is not created: it would otherwise go on sale at once.
export async function saveDraftTickets(api, eventId, drafts) {
  const ids = {};
  const failed = [];
  const list = drafts.filter(ticketComplete);
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    const above = t.after ? list[i - 1] : null;
    if (t.after && (!above || !ids[above.key])) {
      failed.push(`${t.name}: the ticket above it wasn't saved`);
      continue;
    }
    try {
      const res = await api.functions.invoke("manageTicketCatalog", {
        action: "create_tier",
        event_id: eventId,
        name: t.name.trim(),
        description: t.description.trim() || null,
        price: Number(t.price),
        quantity: Number(t.quantity),
        sort_order: i,
        door_only: t.door_only,
        release_at: localInputToReleaseAt(t.at),
        opens_after_tier_id: above ? ids[above.key] : null,
        sales_end_at: localInputToReleaseAt(t.stopAt),
        hide_until_open: !atLaunch(t) && t.hide,
      });
      if (res.data?.error) throw new Error(res.data.error);
      ids[t.key] = res.data?.tier?.id;
    } catch (e) {
      failed.push(`${t.name}: ${e?.message || "could not be saved"}`);
    }
  }
  for (const t of list) {
    const ends = (t.ends || []).map((k) => ids[k]).filter(Boolean);
    if (!ids[t.key] || !ends.length || atLaunch(t)) continue;
    try {
      const res = await api.functions.invoke("manageTicketCatalog", { action: "update_tier", event_id: eventId, id: ids[t.key], end_tier_ids: ends });
      if (res.data?.error) throw new Error(res.data.error);
    } catch (e) {
      failed.push(`${t.name}: its "end these tickets" rule wasn't saved (${e?.message || "error"})`);
    }
  }
  return failed;
}

function ruleText(t, tickets) {
  const name = (k) => tickets.find((x) => x.key === k)?.name || "a ticket";
  const parts = [];
  if (t.after && t.at) parts.push(`or ${shortTime(t.at)}, whichever comes first`);
  else if (!t.after && t.at) parts.push(`goes on sale ${shortTime(t.at)}`);
  if (!atLaunch(t) && t.ends.length) parts.push(`ends ${t.ends.map(name).join(", ")} when it opens`);
  if (t.stopAt) parts.push(`stops selling ${shortTime(t.stopAt)}`);
  if (!atLaunch(t) && t.hide) parts.push("hidden from guests until it opens");
  if (t.door_only) parts.push("door only");
  const s = parts.join(" · ");
  return s ? s[0].toUpperCase() + s.slice(1) : "";
}

export default function CreateTickets({ tickets, onChange, currency, sym, feeMode, fee }) {
  const [editing, setEditing] = useState(null); // key
  // onChange is a state setter: updates go through the latest list, so two
  // quick taps never undo each other.
  const set = (key, patch) => onChange((all) => all.map((t) => (t.key === key ? { ...t, ...patch } : t)));
  const remove = (key) => onChange((all) => {
    const next = all.filter((t) => t.key !== key).map((t) => ({ ...t, ends: t.ends.filter((k) => k !== key) }));
    return next.length ? next.map((t, i) => (i === 0 ? { ...t, after: false } : t)) : [blankTicket()];
  });
  const filled = tickets.filter(ticketComplete);
  const later = tickets.filter((t) => ticketComplete(t) && !atLaunch(t));
  const totalQty = filled.reduce((n, t) => n + Number(t.quantity), 0);
  const totalMoney = filled.reduce((n, t) => n + Number(t.quantity) * Number(t.price), 0);
  const allHidden = later.length > 0 && later.every((t) => t.hide);
  const edited = tickets.find((t) => t.key === editing);

  return (
    <div className="space-y-4">
      <div>
        <div className="flex items-center justify-between px-1 mb-2">
          <p className="text-sm font-semibold">Tickets</p>
          {filled.length > 0 && (
            <p className="text-xs text-muted-foreground">{totalQty} tickets · up to {sym}{Math.round(totalMoney).toLocaleString()}</p>
          )}
        </div>
        {tickets.map((t, i) => (
          <div key={t.key}>
            {i > 0 && (
              <div className="flex items-center gap-2 pl-[22px] py-1.5">
                <span className={`w-px h-7 shrink-0 ${t.after ? "bg-gradient-to-b from-white/20 to-primary/60" : "bg-white/10"}`} />
                <div role="radiogroup" aria-label={`When ${t.name || "this ticket"} goes on sale`} className="flex gap-0.5 p-0.5 rounded-full bg-white/[0.04] border border-border">
                  <button type="button" role="radio" aria-checked={!t.after} onClick={() => set(t.key, { after: false })}
                    className={`px-2.5 py-1 rounded-full text-[11px] whitespace-nowrap ${!t.after ? "bg-white text-black font-semibold" : "text-muted-foreground"}`}>
                    {t.at && !t.after ? "At a set time" : "At launch"}
                  </button>
                  <button type="button" role="radio" aria-checked={t.after} onClick={() => set(t.key, { after: true })}
                    className={`px-2.5 py-1 rounded-full text-[11px] whitespace-nowrap flex items-center gap-1 ${t.after ? "bg-primary text-primary-foreground font-semibold" : "text-muted-foreground"}`}>
                    <ArrowDown className="w-3 h-3" /> When the one above sells out
                  </button>
                </div>
              </div>
            )}
            <TicketCard t={t} i={i} sym={sym} rule={ruleText(t, tickets)} currency={currency} feeMode={feeMode} fee={fee}
              onChange={(patch) => set(t.key, patch)} onEdit={() => setEditing(t.key)} />
          </div>
        ))}
        <button type="button" onClick={() => onChange((all) => [...all, blankTicket()])}
          className="mt-3 w-full h-11 rounded-2xl border border-dashed border-primary/50 text-primary text-sm font-medium flex items-center justify-center gap-2 hover:bg-primary/5">
          <Plus className="w-4 h-4" /> Add another ticket
        </button>
      </div>

      {later.length > 0 && (
        <div className="flex items-center gap-3 rounded-2xl border border-border/60 bg-secondary/40 px-4 py-3">
          <EyeOff className="w-4 h-4 text-muted-foreground shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium">Hide later tickets until they open</p>
            <p className="text-xs text-muted-foreground">Otherwise guests see them as “Up next” with their price</p>
          </div>
          <Switch checked={allHidden} aria-label="Hide later tickets until they open"
            onCheckedChange={(v) => onChange((all) => all.map((t) => (ticketComplete(t) && !atLaunch(t) ? { ...t, hide: v } : t)))} />
        </div>
      )}

      {filled.length > 0 && <GuestView tickets={filled} sym={sym} />}

      {edited && createPortal(
        <TicketSheet t={edited} tickets={tickets} index={tickets.indexOf(edited)} sym={sym} currency={currency} feeMode={feeMode} fee={fee}
          onChange={(patch) => set(edited.key, patch)}
          onRemove={() => { remove(edited.key); setEditing(null); }}
          onClose={() => setEditing(null)} />,
        document.body,
      )}
    </div>
  );
}

function TicketCard({ t, i, sym, rule, currency, feeMode, fee, onChange, onEdit }) {
  const started = t.name || t.price !== "" || t.quantity !== "";
  const pill = !started ? null
    : atLaunch(t) ? { l: "On sale at launch", c: "text-emerald-300 bg-emerald-400/10 border-emerald-400/25" }
    : { l: "Up next", c: "text-amber-300 bg-amber-400/10 border-amber-400/25" };
  const field = "flex items-center gap-1.5 rounded-xl bg-background/60 border border-border h-11 px-3 focus-within:ring-2 focus-within:ring-primary/50";
  return (
    <div className="rounded-2xl border border-border/60 bg-secondary/40 p-3.5">
      <div className="flex items-center gap-2">
        <span className="w-6 h-6 rounded-full bg-white/10 text-[11px] font-bold flex items-center justify-center shrink-0">{i + 1}</span>
        <input value={t.name} onChange={(e) => onChange({ name: e.target.value })} placeholder="Ticket name" aria-label="Ticket name" maxLength={80}
          className="flex-1 min-w-0 bg-transparent text-[15px] font-semibold outline-none placeholder:text-muted-foreground/50" />
        {pill && <span className={`text-[10px] px-1.5 py-0.5 rounded-full border shrink-0 ${pill.c}`}>{pill.l}</span>}
        <button type="button" onClick={onEdit} aria-label={`More options for ${t.name || "this ticket"}`} className="p-1 text-muted-foreground hover:text-foreground shrink-0">
          <Pencil className="w-3.5 h-3.5" />
        </button>
      </div>
      {t.description && <p className="text-xs text-muted-foreground mt-0.5 ml-8 whitespace-pre-line break-words">{t.description}</p>}
      <div className="grid grid-cols-2 gap-2 mt-2.5 ml-8">
        <label className={field}>
          <span className="text-muted-foreground text-sm">{sym}</span>
          <input value={t.price} onChange={(e) => onChange({ price: e.target.value })} type="number" min={0} inputMode="decimal" placeholder="Price" aria-label="Price"
            className="w-full min-w-0 bg-transparent text-sm font-semibold outline-none placeholder:font-normal placeholder:text-muted-foreground/50" />
        </label>
        <label className={field}>
          <input value={t.quantity} onChange={(e) => onChange({ quantity: e.target.value })} type="number" min={1} inputMode="numeric" placeholder="How many" aria-label="How many tickets"
            className="w-full min-w-0 bg-transparent text-sm font-semibold outline-none placeholder:font-normal placeholder:text-muted-foreground/50" />
          {t.quantity !== "" && <span className="text-muted-foreground text-xs">tickets</span>}
        </label>
      </div>
      <TierPriceWarning price={t.price} currency={currency} feeMode={feeMode} fee={fee} className="mt-2 ml-8" />
      {rule && (
        <div className="mt-2.5 ml-8 flex items-start gap-1.5 rounded-lg bg-amber-400/5 border border-amber-400/15 px-2 py-1.5">
          {t.door_only ? <ScanLine className="w-3 h-3 text-amber-300 mt-0.5 shrink-0" /> : <Zap className="w-3 h-3 text-amber-300 mt-0.5 shrink-0" />}
          <p className="text-[11px] text-amber-100/90 leading-snug">{rule}</p>
        </div>
      )}
    </div>
  );
}

function GuestView({ tickets, sym }) {
  const online = tickets.filter((t) => !t.door_only);
  const shown = online.filter((t) => atLaunch(t) || !t.hide);
  if (!online.length) return null;
  return (
    <div className="rounded-2xl border border-border/60 bg-black/30 p-3.5 space-y-2.5">
      <p className="text-[11px] uppercase tracking-wider text-muted-foreground flex items-center gap-1.5"><Eye className="w-3 h-3" /> What guests see at launch</p>
      {shown.map((t) => {
        const i = tickets.indexOf(t);
        const when = t.after ? `Opens when ${tickets[i - 1]?.name || "the ticket above"} sells out${t.at ? `, or ${shortTime(t.at)}` : ""}` : t.at ? `On sale ${shortTime(t.at)}` : "";
        return (
          <div key={t.key} className="flex items-center gap-3">
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium truncate">{t.name}</p>
              {when && <p className="text-[11px] text-sky-300 truncate">{when}</p>}
            </div>
            <span className="text-sm font-semibold">{sym}{Number(t.price).toFixed(Number.isInteger(Number(t.price)) ? 0 : 2)}</span>
            {atLaunch(t)
              ? <span className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-primary text-primary-foreground">Buy</span>
              : <span className="text-xs px-3 py-1.5 rounded-lg bg-white/5 text-muted-foreground border border-border">Up next</span>}
          </div>
        );
      })}
      {online.length > shown.length && (
        <p className="text-[11px] text-muted-foreground">{online.length - shown.length} more hidden until {online.length - shown.length > 1 ? "they open" : "it opens"}</p>
      )}
    </div>
  );
}

function Row({ title, hint, checked, onChange }) {
  return (
    <div className="flex items-center gap-3">
      <div className="flex-1 min-w-0">
        <p className="text-sm">{title}</p>
        {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
      </div>
      <Switch checked={checked} onCheckedChange={onChange} aria-label={title} />
    </div>
  );
}

const DT = "flex h-11 w-full rounded-xl border border-border bg-background/60 px-3 text-base md:text-sm [color-scheme:dark]";

function TicketSheet({ t, tickets, index, sym, currency, feeMode, fee, onChange, onRemove, onClose }) {
  const mode = t.after ? "after" : t.at ? "at" : "now";
  const setMode = (m) => onChange(m === "after" ? { after: true } : m === "at" ? { after: false } : { after: false, at: "" });
  const [atOpen, setAtOpen] = useState(mode === "at");
  const others = tickets.filter((x) => x.key !== t.key && (x.name || x.price !== ""));
  const label = (x) => x.name || `Ticket ${tickets.indexOf(x) + 1}`;
  const notAtLaunch = mode !== "now" || atOpen;
  return (
    <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/60" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Ticket options" onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-t-3xl sm:rounded-3xl border border-border bg-card p-5 pb-[calc(20px+env(safe-area-inset-bottom))] space-y-5">
        <div className="flex items-center justify-between gap-3">
          <h3 className="font-heading font-semibold text-lg truncate">{t.name || `Ticket ${index + 1}`}</h3>
          <button type="button" onClick={onClose} className="w-8 h-8 rounded-full bg-white/5 flex items-center justify-center shrink-0" aria-label="Close">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="space-y-3">
          <div>
            <label htmlFor="ct-name" className="block text-[11px] font-medium text-muted-foreground mb-1.5">Name</label>
            <input id="ct-name" value={t.name} maxLength={80} onChange={(e) => onChange({ name: e.target.value })} placeholder="Ticket name"
              className="flex h-11 w-full rounded-xl border border-border bg-background/60 px-3 text-base md:text-sm" />
          </div>
          <div>
            <label htmlFor="ct-desc" className="block text-[11px] font-medium text-muted-foreground mb-1.5">Short line under the name (optional)</label>
            <input id="ct-desc" value={t.description} maxLength={280} onChange={(e) => onChange({ description: e.target.value })} placeholder="e.g. 11:00–11:45 entry, or includes a drink"
              className="flex h-11 w-full rounded-xl border border-border bg-background/60 px-3 text-base md:text-sm" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="ct-price" className="block text-[11px] font-medium text-muted-foreground mb-1.5">Price ({sym})</label>
              <input id="ct-price" type="number" min={0} inputMode="decimal" value={t.price} onChange={(e) => onChange({ price: e.target.value })}
                className="flex h-11 w-full rounded-xl border border-border bg-background/60 px-3 text-base md:text-sm" />
            </div>
            <div>
              <label htmlFor="ct-qty" className="block text-[11px] font-medium text-muted-foreground mb-1.5">How many</label>
              <input id="ct-qty" type="number" min={1} inputMode="numeric" value={t.quantity} onChange={(e) => onChange({ quantity: e.target.value })}
                className="flex h-11 w-full rounded-xl border border-border bg-background/60 px-3 text-base md:text-sm" />
            </div>
          </div>
          <TierPriceWarning price={t.price} currency={currency} feeMode={feeMode} fee={fee} />
        </div>

        <div className="space-y-3">
          <p className="text-sm font-semibold flex items-center gap-2"><Clock className="w-4 h-4 text-primary" /> When does it go on sale?</p>
          <div role="radiogroup" aria-label="When does it go on sale" className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-secondary/60 border border-border">
            {[{ v: "now", l: "At launch" }, { v: "at", l: "Date & time" }, ...(index > 0 ? [{ v: "after", l: "When the one above sells out" }] : [])].map((o) => {
              const on = o.v === "at" ? (mode === "at" || (mode === "now" && atOpen)) : o.v === "now" ? mode === "now" && !atOpen : mode === o.v;
              return (
                <button key={o.v} type="button" role="radio" aria-checked={on}
                  onClick={() => { setAtOpen(o.v === "at"); setMode(o.v); }}
                  className={`rounded-lg px-1.5 py-2 text-xs font-medium leading-tight ${on ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}>
                  {o.l}
                </button>
              );
            })}
          </div>
          {(mode === "at" || (mode === "now" && atOpen)) && (
            <input type="datetime-local" aria-label="On sale from" value={t.at} onChange={(e) => onChange({ at: e.target.value })} className={DT} />
          )}
          {mode === "after" && (
            <>
              <Row title="Or at a set time" hint="Whichever comes first" checked={!!t.at || atOpen}
                onChange={(v) => { setAtOpen(v); if (!v) onChange({ at: "" }); }} />
              {(t.at || atOpen) && <input type="datetime-local" aria-label="Fallback time" value={t.at} onChange={(e) => onChange({ at: e.target.value })} className={DT} />}
            </>
          )}
          {notAtLaunch && (
            <Row title="Hide it until it goes on sale"
              hint={t.hide ? "Guests won't see it or its price before then." : "Guests see it as “Up next” with its price, but can't buy it yet."}
              checked={t.hide} onChange={(v) => onChange({ hide: v })} />
          )}
        </div>

        {notAtLaunch && others.length > 0 && (
          <div className="space-y-2">
            <p className="text-sm font-semibold flex items-center gap-2"><Zap className="w-4 h-4 text-amber-300" /> When it goes on sale, end these</p>
            {others.map((x) => {
              const on = t.ends.includes(x.key);
              return (
                <button key={x.key} type="button" role="checkbox" aria-checked={on}
                  onClick={() => onChange({ ends: on ? t.ends.filter((k) => k !== x.key) : [...t.ends, x.key] })}
                  className={`w-full flex items-center gap-3 rounded-xl border px-3 py-2.5 text-left ${on ? "border-primary bg-primary/10" : "border-border bg-secondary/30"}`}>
                  <span className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 ${on ? "bg-primary border-primary" : "border-white/30"}`}>
                    {on && <Check className="w-3.5 h-3.5 text-white" />}
                  </span>
                  <span className="flex-1 min-w-0 text-sm truncate">{label(x)}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="space-y-3">
          <Row title="Stop selling at a set time" hint="e.g. end online sales when doors open" checked={!!t.stopAt || t._stop}
            onChange={(v) => onChange(v ? { _stop: true } : { stopAt: "", _stop: false })} />
          {(t.stopAt || t._stop) && <input type="datetime-local" aria-label="Stop selling at" value={t.stopAt} onChange={(e) => onChange({ stopAt: e.target.value })} className={DT} />}
          <Row title="Door only" hint="Hidden from the event page; sold only through the scanner's door QR." checked={t.door_only} onChange={(v) => onChange({ door_only: v })} />
        </div>

        <Button type="button" className="w-full h-12 rounded-xl font-semibold" onClick={onClose}>Done</Button>
        <Button type="button" variant="ghost" className="w-full rounded-xl text-destructive hover:text-destructive" onClick={onRemove}>
          <Trash2 className="w-4 h-4" /> Remove ticket
        </Button>
      </div>
    </div>
  );
}
