import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { AlertTriangle } from "lucide-react";
import { api } from "@/api/data";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";
import LoadingSpinner from "@/components/LoadingSpinner";
import { EVENT_CURRENCIES, currencySymbol, formatMoney } from "@/lib/money";
import {
  effectiveFee, estimateMargin, feeLabel, parseFeeFixedInput, parseFeePercentInput,
  STRIPE_CARD_CASES, STRIPE_PAYOUT_PERCENT,
} from "@/lib/fees";
import { FEE_DEFAULTS_QUERY_KEY, useFeeDefaults } from "@/hooks/useEventFee";

// Admin controls for the platform fee. Everything here only shows and sends
// values: the adminEvents edge function checks the admin role, validates and
// writes. Hosts have no route to any of it.

const CODES = EVENT_CURRENCIES.map((c) => c.code);
const major = (minor) => (Number(minor) / 100).toFixed(2);
// "£" for most, "AED" (no trailing space) for the dirham.
const sym = (code) => currencySymbol(code).trim();

function Warning({ children }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-400">
      <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
      <span>{children}</span>
    </div>
  );
}

// Estimated margin for one sample ticket: the platform fee minus Stripe's
// processing cost and payout fee, for three kinds of card. An estimate only.
// fee: { percent, fixedMinor }.
export function MarginEstimate({ fee, currency, feeMode }) {
  const [price, setPrice] = useState("20.00");
  const priceMinor = Math.round((Number(price) || 0) * 100);
  const valid = priceMinor > 0;
  const rows = valid ? STRIPE_CARD_CASES.map((card) => ({ card, ...estimateMargin(priceMinor, feeMode, fee, card, currency) })) : [];
  const zeroFee = fee.percent <= 0 && fee.fixedMinor <= 0;
  const losing = rows.filter((r) => r.marginMinor < 0);
  const cardFixed = String(currency).toLowerCase() === "aed" ? "AED 1.00" : `${sym(currency)}0.20`;

  return (
    <div className="rounded-xl border border-border bg-secondary/30 p-3 space-y-2" data-testid="margin-estimate">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs font-semibold">Estimated margin per ticket</p>
        <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
          Sample price ({sym(currency)})
          <Input value={price} onChange={(e) => setPrice(e.target.value)} inputMode="decimal"
            aria-label="Sample ticket price" className="h-8 w-20 rounded-lg text-xs" />
        </label>
      </div>
      {!valid ? (
        <p className="text-[11px] text-muted-foreground">Type a sample ticket price.</p>
      ) : (
        <>
          <p className="text-[11px] text-muted-foreground">
            Platform fee {formatMoney(rows[0].feeMinor, currency)} on a charge of {formatMoney(rows[0].chargeMinor, currency)}
            {feeMode === "pass_on" ? " (fee added at checkout)" : " (fee absorbed by the host)"}.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead>
                <tr className="text-muted-foreground text-left">
                  <th className="font-normal py-1 pr-2">Card</th>
                  <th className="font-normal py-1 pr-2 text-right">Stripe cost</th>
                  <th className="font-normal py-1 pr-2 text-right">Payout fee</th>
                  <th className="font-normal py-1 text-right">Margin</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.card.id} className="border-t border-border/60">
                    <td className="py-1 pr-2">{r.card.label} <span className="text-muted-foreground">({r.card.percent}% + {cardFixed})</span></td>
                    <td className="py-1 pr-2 text-right">{formatMoney(r.processingMinor, currency)}</td>
                    <td className="py-1 pr-2 text-right">{formatMoney(r.payoutMinor, currency)}</td>
                    <td className={`py-1 text-right font-semibold ${r.marginMinor < 0 ? "text-destructive" : ""}`} data-testid={`margin-${r.card.id}`}>
                      {r.marginMinor < 0 ? "-" : ""}{formatMoney(Math.abs(r.marginMinor), currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-[10px] text-muted-foreground leading-relaxed">
            Estimate only, not Stripe's real bill. It takes the card rate on the charged amount and a {STRIPE_PAYOUT_PERCENT}% payout
            fee on the host's share. It leaves out currency conversion, refunds, disputes and promoter commission.
          </p>
        </>
      )}
      {zeroFee && <Warning>No platform fee: DoorMan pays Stripe's cost on these tickets.</Warning>}
      {!zeroFee && losing.length > 0 && (
        <Warning>
          At this ticket price the estimate is a loss for: {losing.map((r) => r.card.label).join(", ")}. DoorMan would pay part of Stripe's cost.
        </Warning>
      )}
    </div>
  );
}

// (a) The default fee, for every event that has no fee of its own.
export function PlatformFeeCard() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { defaults, loading } = useFeeDefaults();
  const [percent, setPercent] = useState("");
  const [fixed, setFixed] = useState({ gbp: "", eur: "", usd: "", aed: "" });
  const [saving, setSaving] = useState(false);
  const [sampleCurrency, setSampleCurrency] = useState("gbp");
  const [sampleMode, setSampleMode] = useState("pass_on");

  // Fill the form from the stored default once it has loaded, and again after
  // a save.
  useEffect(() => {
    if (loading) return;
    setPercent(String(defaults.percent));
    setFixed({
      gbp: major(defaults.fixedMinor.gbp), eur: major(defaults.fixedMinor.eur),
      usd: major(defaults.fixedMinor.usd), aed: major(defaults.fixedMinor.aed),
    });
  }, [loading, defaults]);

  const parsedPercent = parseFeePercentInput(percent);
  const parsedFixed = Object.fromEntries(CODES.map((c) => [c, parseFeeFixedInput(fixed[c], c)]));
  const error = parsedPercent.error
    || (parsedPercent.value === null ? "Percent: type a number (0 is allowed)" : "")
    || CODES.map((c) => parsedFixed[c].error
      || (parsedFixed[c].value === null ? `Fixed part for ${c.toUpperCase()}: type an amount (0 is allowed)` : "")).find(Boolean)
    || "";
  const typed = error ? null : {
    percent: parsedPercent.value,
    fixedMinor: Object.fromEntries(CODES.map((c) => [c, parsedFixed[c].value])),
  };
  const changed = !!typed && (typed.percent !== defaults.percent
    || CODES.some((c) => typed.fixedMinor[c] !== defaults.fixedMinor[c]));

  async function save() {
    if (!typed) return;
    const summary = CODES.map((c) => `${c.toUpperCase()}: ${feeLabel(c, { percent: typed.percent, fixedMinor: typed.fixedMinor[c] })}`).join("\n");
    if (!window.confirm(`Change the platform fee for every event without its own fee?\n\n${summary}\n\nNew orders use it straight away. Existing orders do not change.`)) return;
    setSaving(true);
    try {
      await api.admin.setDefaultFee(typed);
      await queryClient.invalidateQueries({ queryKey: FEE_DEFAULTS_QUERY_KEY });
      toast({ title: "Platform fee saved" });
    } catch (e) {
      toast({ title: e.message || "Couldn't save the fee", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <div className="py-10"><LoadingSpinner /></div>;

  return (
    <div className="bg-card rounded-xl border border-border p-4 space-y-3" data-testid="platform-fee-card">
      <div>
        <h2 className="font-heading font-bold text-base">Platform fee</h2>
        <p className="text-xs text-muted-foreground mt-0.5">
          The default for every event: a percent of the ticket price plus a fixed part per ticket. An event with its own fee is not affected.
        </p>
      </div>
      <div>
        <label className="text-xs text-muted-foreground" htmlFor="default-fee-percent">Percent (%)</label>
        <Input id="default-fee-percent" value={percent} onChange={(e) => setPercent(e.target.value)}
          inputMode="decimal" className="mt-1 rounded-lg h-10 max-w-[10rem]" />
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {CODES.map((c) => (
          <div key={c}>
            <label className="text-xs text-muted-foreground" htmlFor={`default-fee-fixed-${c}`}>Fixed · {c.toUpperCase()} ({sym(c)})</label>
            <Input id={`default-fee-fixed-${c}`} value={fixed[c]} inputMode="decimal"
              onChange={(e) => setFixed((prev) => ({ ...prev, [c]: e.target.value }))}
              className="mt-1 rounded-lg h-10" />
          </div>
        ))}
      </div>
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}

      {typed && (
        <>
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <span>Estimate for</span>
            <select value={sampleCurrency} onChange={(e) => setSampleCurrency(e.target.value)} aria-label="Estimate currency"
              className="h-8 rounded-md border border-input bg-transparent px-2 text-xs text-foreground">
              {EVENT_CURRENCIES.map((c) => <option key={c.code} value={c.code}>{c.code.toUpperCase()}</option>)}
            </select>
            <select value={sampleMode} onChange={(e) => setSampleMode(e.target.value)} aria-label="Estimate fee mode"
              className="h-8 rounded-md border border-input bg-transparent px-2 text-xs text-foreground">
              <option value="pass_on">Fee added at checkout</option>
              <option value="absorb">Fee absorbed by the host</option>
            </select>
          </div>
          <MarginEstimate currency={sampleCurrency} feeMode={sampleMode}
            fee={{ percent: typed.percent, fixedMinor: typed.fixedMinor[sampleCurrency] }} />
        </>
      )}

      <Button className="rounded-lg" onClick={save} disabled={saving || !changed}>
        {saving ? "Saving..." : "Save platform fee"}
      </Button>
    </div>
  );
}

// (b) One event's own fee. An empty input means "use the default" for that
// part. `event` needs id, title, currency, fee_mode, fee_percent,
// fee_fixed_minor.
export function EventFeeDialog({ event, onClose, onSaved }) {
  const { toast } = useToast();
  const { defaults, loading } = useFeeDefaults();
  const currency = String(event.currency || "gbp").toLowerCase();
  const base = effectiveFee({ currency }, defaults);
  const [percent, setPercent] = useState(event.fee_percent == null ? "" : String(Number(event.fee_percent)));
  const [fixed, setFixed] = useState(event.fee_fixed_minor == null ? "" : major(event.fee_fixed_minor));
  const [saving, setSaving] = useState(false);

  const parsedPercent = parseFeePercentInput(percent);
  const parsedFixed = parseFeeFixedInput(fixed, currency);
  const error = parsedPercent.error || parsedFixed.error || "";
  const override = error ? null : { fee_percent: parsedPercent.value, fee_fixed_minor: parsedFixed.value };
  const preview = override ? effectiveFee({ currency, ...override }, defaults) : null;
  const hasOverride = event.fee_percent != null || event.fee_fixed_minor != null;

  async function send(values, doneTitle) {
    setSaving(true);
    try {
      const res = await api.admin.setEventFee(event.id, values);
      const low = res?.tiers_below_minimum || [];
      toast({
        title: doneTitle,
        description: low.length
          ? `Checkout will now refuse these tickets, their price is under the new minimum of ${formatMoney(res.min_price_minor, currency)}: ${low.join(", ")}`
          : undefined,
      });
      await onSaved();
    } catch (e) {
      toast({ title: e.message || "Couldn't save the fee", variant: "destructive" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 bg-black/70 z-[60] flex items-center justify-center px-4 py-4" onClick={onClose}>
      <div className="bg-card rounded-2xl border border-border p-5 w-full max-w-md max-h-[90vh] overflow-y-auto space-y-3"
        onClick={(e) => e.stopPropagation()} data-testid="event-fee-dialog">
        <div>
          <h2 className="font-heading font-bold text-lg">Edit fee</h2>
          <p className="text-xs text-muted-foreground truncate">{event.title || "Untitled"} · {currency.toUpperCase()}</p>
        </div>
        <p className="text-xs text-muted-foreground">
          Platform default: {feeLabel(currency, base)}. Leave an input empty to use the default for that part. New orders use the new fee straight away; existing orders do not change.
        </p>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="text-xs text-muted-foreground" htmlFor="event-fee-percent">Percent (%)</label>
            <Input id="event-fee-percent" value={percent} onChange={(e) => setPercent(e.target.value)}
              inputMode="decimal" placeholder={`Default ${base.percent}`} className="mt-1 rounded-lg h-10" />
          </div>
          <div>
            <label className="text-xs text-muted-foreground" htmlFor="event-fee-fixed">Fixed ({sym(currency)})</label>
            <Input id="event-fee-fixed" value={fixed} onChange={(e) => setFixed(e.target.value)}
              inputMode="decimal" placeholder={`Default ${major(base.fixedMinor)}`} className="mt-1 rounded-lg h-10" />
          </div>
        </div>
        {error && <p className="text-xs text-destructive" role="alert">{error}</p>}
        {preview && (
          <>
            <p className="text-xs">
              This event will pay: <span className="font-semibold" data-testid="event-fee-preview">{feeLabel(currency, preview)}</span>
              {!preview.custom && <span className="text-muted-foreground"> (the default)</span>}
            </p>
            <MarginEstimate fee={preview} currency={currency} feeMode={event.fee_mode} />
          </>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          <Button variant="secondary" className="rounded-lg" onClick={onClose} disabled={saving}>Cancel</Button>
          {hasOverride && (
            <Button variant="secondary" className="rounded-lg" disabled={saving}
              onClick={() => send({ percent: null, fixedMinor: null }, "Fee reset to the default")}>
              Reset to default
            </Button>
          )}
          <Button className="rounded-lg flex-1" disabled={saving || loading || !override}
            onClick={() => send({ percent: override.fee_percent, fixedMinor: override.fee_fixed_minor }, preview.custom ? "Event fee saved" : "Fee reset to the default")}>
            {saving ? "Saving..." : "Save"}
          </Button>
        </div>
      </div>
    </div>
  );
}

// The fee line shown on an event row in the admin lists.
export function EventFeeLine({ event }) {
  const { defaults, loading } = useFeeDefaults();
  const fee = effectiveFee(event, defaults);
  // An admin must never read a stand-in value as the real fee.
  if (loading) return <span data-testid="event-fee-line">Fee: …</span>;
  return (
    <span data-testid="event-fee-line">
      Fee: {feeLabel(event.currency, fee)}
      {fee.custom && <span className="ml-1.5 text-[9px] bg-amber-500/20 text-amber-400 px-1.5 py-0.5 rounded-full font-semibold uppercase">Custom</span>}
    </span>
  );
}

// (c) Every event with its own fee, so all special deals are in one place.
export function CustomFeeList() {
  const [rows, setRows] = useState(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    api.admin.listCustomFeeEvents()
      .then((data) => { if (active) { setRows(data); setFailed(false); } })
      .catch((e) => { console.error(e); if (active) setFailed(true); });
    return () => { active = false; };
  }, [reload]);

  return (
    <div className="bg-card rounded-xl border border-border p-4" data-testid="custom-fee-list">
      <h2 className="font-heading font-bold text-base">Events with a custom fee</h2>
      <p className="text-xs text-muted-foreground mt-0.5 mb-3">Every event that does not pay the default.</p>
      {failed ? (
        <p className="text-sm text-muted-foreground">Couldn't load the list.</p>
      ) : rows === null ? (
        <div className="py-6"><LoadingSpinner /></div>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No event has a custom fee.</p>
      ) : (
        <div className="divide-y divide-border/60">
          {rows.map((ev) => (
            <div key={ev.id} className="flex items-center gap-2 py-2" data-testid="custom-fee-row">
              <div className="flex-1 min-w-0">
                <Link to={`/event/${ev.id}`} className="text-sm font-semibold truncate block hover:underline">{ev.title || "Untitled"}</Link>
                <p className="text-xs text-muted-foreground">
                  <EventFeeLine event={ev} /> · {ev.tickets_sold} sold
                </p>
              </div>
              <Button size="sm" variant="secondary" className="rounded-lg h-8" onClick={() => setEditing(ev)}>Edit fee</Button>
            </div>
          ))}
        </div>
      )}
      {editing && (
        <EventFeeDialog event={editing} onClose={() => setEditing(null)}
          onSaved={async () => { setEditing(null); setReload((n) => n + 1); }} />
      )}
    </div>
  );
}
