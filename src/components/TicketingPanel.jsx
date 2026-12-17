import { currencySymbol } from "@/lib/money";
import TierPriceWarning from "@/components/TierPriceWarning";
import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { tierRemaining, formatReleaseAt, releaseAtToLocalInput, localInputToReleaseAt } from "@/lib/tiers";
import { Link } from "react-router-dom";
import { api } from "@/api/data";
import { Tag, Plus, Trash2, Loader2, BarChart3, X, Clock, ScanLine, Zap, Pencil, EyeOff, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/use-toast";
import { bookingFee } from "@/lib/fees";

// Same look as the shadcn <Input>, on a native element (datetime-local).
const DATETIME_INPUT = "flex w-full rounded-xl border border-border bg-secondary/50 px-3 h-11 text-base shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:text-sm";
const FIELD = "bg-secondary/50 border-border h-11 rounded-xl";

// Where a tier is in its life, for the pill on its card.
const STATUS = {
  on_sale: { l: "On sale", c: "text-emerald-300 bg-emerald-400/10 border-emerald-400/25" },
  waiting: { l: "Up next", c: "text-amber-300 bg-amber-400/10 border-amber-400/25" },
  scheduled: { l: "Scheduled", c: "text-cyan-300 bg-cyan-400/10 border-cyan-400/25" },
  sold_out: { l: "Sold out", c: "text-rose-300 bg-rose-400/10 border-rose-400/25" },
  ended: { l: "Ended", c: "text-muted-foreground bg-white/5 border-white/10" },
};

const isFuture = (at) => !!at && new Date(at).getTime() > Date.now();

function tierState(t) {
  if (t.sales_status === "closed") return "ended";
  if (t.sales_status === "waiting") return "waiting";
  if (t.sales_status === "sold_out" || (Number(t.quantity) > 0 && Number(t.sold) >= Number(t.quantity))) return "sold_out";
  if (t.sales_end_at && !isFuture(t.sales_end_at)) return "ended";
  if (isFuture(t.release_at)) return "scheduled";
  return "on_sale";
}

// "First Release · 11:00–11:45 entry": tiers often share a name.
function tierLabel(t) {
  if (!t) return "another tier";
  const d = (t.description || "").split("\n")[0].trim();
  return d ? `${t.name} · ${d.length > 32 ? `${d.slice(0, 31)}…` : d}` : t.name;
}

// "First Release" -> "Second Release", "Release 2" -> "Release 3"; anything
// else keeps its name. Used to start the next release from a tier's card.
const ORDINALS = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth", "Ninth", "Tenth"];
function nextReleaseName(name = "") {
  const ord = ORDINALS.findIndex((o) => new RegExp(`\\b${o}\\b`, "i").test(name));
  if (ord >= 0 && ord < ORDINALS.length - 1) {
    return name.replace(new RegExp(`\\b${ORDINALS[ord]}\\b`, "i"), (m) => (m[0] === m[0].toLowerCase() ? ORDINALS[ord + 1].toLowerCase() : ORDINALS[ord + 1]));
  }
  const num = name.match(/(\d+)(?!.*\d)/);
  if (num) return name.slice(0, num.index) + (Number(num[1]) + 1) + name.slice(num.index + num[1].length);
  return name;
}

// The rules on a tier, in one line for its card.
function ruleLine(t, tiers) {
  const byId = (id) => tiers.find((x) => x.id === id);
  const state = tierState(t);
  const notOpened = !t.opened_at;
  const parts = [];
  if (state === "waiting") {
    parts.push(`Opens when ${tierLabel(byId(t.opens_after_tier_id))} sells out${t.release_at ? `, or ${formatReleaseAt(t.release_at)}` : ""}`);
  } else if (state === "scheduled") {
    parts.push(`Goes on sale ${formatReleaseAt(t.release_at)}`);
  }
  if (notOpened && t.end_tier_ids?.length) {
    parts.push(`then ends ${t.end_tier_ids.map((id) => tierLabel(byId(id))).join(", ")}`);
  }
  if (t.sales_end_at) parts.push(`${isFuture(t.sales_end_at) ? "stops selling" : "stopped selling"} ${formatReleaseAt(t.sales_end_at)}`);
  if (notOpened && t.hide_until_open && (state === "waiting" || state === "scheduled")) parts.push("hidden from guests until then");
  const line = parts.join(" · ");
  return line ? line[0].toUpperCase() + line.slice(1) : "";
}

// stripeActive: null while loading, then whether the payout account is ready —
// tier creation is server-gated on the same rule, this is the friendly path.
// fee: the event's platform fee, from useEventFee (its override or the default).
// feeMode: the event's fee_mode; under 'pass_on' each tier notes the booking
// fee that gets added to the buyer's price at checkout (browsing shows face).
export default function TicketingPanel({ eventId, paid, currency, stripeActive = null, feeMode = "absorb", fee }) {
  const { toast } = useToast();
  const [tiers, setTiers] = useState([]);
  const [promos, setPromos] = useState([]);
  const [loading, setLoading] = useState(true);
  const [newPromo, setNewPromo] = useState({ code: "", discount_percent: "", max_uses: "" });
  const [sheet, setSheet] = useState(null); // null, { new: true } or a tier

  useEffect(() => { load(); }, [eventId]);
  // Keep the counts live while the page is open (not while a sheet is open,
  // so a refresh never moves what the host is editing).
  useEffect(() => {
    if (sheet) return undefined;
    const iv = setInterval(() => { if (document.visibilityState === "visible") load(true); }, 20000);
    return () => clearInterval(iv);
  }, [eventId, sheet]);

  async function load(quiet = false) {
    if (!quiet) setLoading(true);
    try {
      const [t, p] = await Promise.all([
        api.entities.TicketTier.filter({ event_id: eventId }),
        api.entities.PromoCode.filter({ event_id: eventId }),
      ]);
      t.sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
      setTiers(t);
      setPromos(p);
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }

  async function catalog(body, success) {
    const res = await api.functions.invoke("manageTicketCatalog", { event_id: eventId, ...body });
    if (res.data?.error) throw new Error(res.data.error);
    await load(true);
    if (success) toast({ title: success });
    return res.data;
  }

  async function tierAction(body, success) {
    try {
      await catalog(body, success);
      setSheet(null);
    } catch (e) {
      console.error("TicketTier update failed:", e);
      toast({ title: "Couldn't update tier", description: e?.message || "Only the event host can edit tiers.", variant: "destructive" });
    }
  }

  async function addPromo() {
    if (!newPromo.code || !newPromo.discount_percent || !newPromo.max_uses) {
      toast({ title: "Fill in all promo fields" });
      return;
    }
    try {
      await catalog({
        action: "create_promo",
        code: newPromo.code.trim(),
        discount_percent: Number(newPromo.discount_percent),
        max_uses: Number(newPromo.max_uses),
      }, "Promo code added");
      setNewPromo({ code: "", discount_percent: "", max_uses: "" });
    } catch (e) {
      console.error("PromoCode create failed:", e);
      toast({ title: "Couldn't save promo code", description: e?.message || "Only the event host can add promo codes.", variant: "destructive" });
    }
  }

  async function removePromo(pid) {
    try {
      await catalog({ action: "delete_promo", id: pid });
    } catch (e) {
      console.error("PromoCode delete failed:", e);
      toast({ title: "Couldn't delete promo code", description: e?.message || "Only the event host can delete promo codes.", variant: "destructive" });
    }
  }

  if (!paid) return null;
  if (loading) {
    return <div className="flex justify-center py-6"><Loader2 className="w-5 h-5 animate-spin text-muted-foreground" /></div>;
  }
  const sym = currencySymbol(currency);
  const sold = tiers.reduce((n, t) => n + Number(t.sold || 0), 0);

  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <p className="text-sm font-semibold">Releases <span className="text-muted-foreground font-normal">· {sold} sold</span></p>
          <Link to={`/event/${eventId}/analytics`}>
            <Button variant="outline" size="sm" className="rounded-lg text-xs gap-1.5 h-8">
              <BarChart3 className="w-3.5 h-3.5" /> Analytics
            </Button>
          </Link>
        </div>
        {tiers.map((t) => (
          <TierCard key={t.id} t={t} tiers={tiers} sym={sym} feeMode={feeMode} fee={fee}
            onOpen={() => setSheet(t)}
            onNext={stripeActive === false ? null : () => setSheet({ new: true, from: t })}
            onQuick={(body, msg) => tierAction({ action: "update_tier", id: t.id, ...body }, msg)} />
        ))}
        {tiers.length === 0 && <p className="text-xs text-muted-foreground">No tiers yet. Add one to start selling.</p>}
      </div>

      {stripeActive === false ? (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-amber-400 text-xs leading-relaxed">
          Ticket money is paid straight to your Stripe account, so payment setup must be finished
          before you can sell tickets.{" "}
          <Link to="/profile" className="underline font-semibold">Finish Stripe setup</Link>.
        </div>
      ) : (
        <div className="space-y-1.5">
          <button type="button" onClick={() => setSheet({ new: true })}
            className="w-full h-11 rounded-xl border border-dashed border-primary/50 text-primary text-sm font-medium flex items-center justify-center gap-2 hover:bg-primary/5">
            <Plus className="w-4 h-4" /> Add a tier
          </button>
          <p className="text-[11px] text-muted-foreground text-center">Tiers save as soon as you add or change them.</p>
        </div>
      )}

      <div className="space-y-2 pt-1">
        <p className="text-sm font-semibold flex items-center gap-2"><Tag className="w-4 h-4" /> Promo codes</p>
        {promos.map((p) => (
          <div key={p.id} className="bg-secondary/30 rounded-xl p-3 border border-border/60 flex items-center gap-3">
            <div className="flex-1">
              <p className="text-sm font-medium font-mono">{p.code}</p>
              <p className="text-xs text-muted-foreground">
                {p.discount_percent}% off · {p.used_count || 0}/{p.max_uses} used · {sym}{Number(p.total_discount_given || 0).toFixed(2)} given
                {p.status === "exhausted" && <span className="text-amber-400"> · Maxed</span>}
              </p>
            </div>
            <button onClick={() => removePromo(p.id)} className="text-muted-foreground hover:text-destructive transition-colors" aria-label={`Delete ${p.code}`}>
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        ))}
        {promos.length === 0 && <p className="text-xs text-muted-foreground">No promo codes yet.</p>}
        <div className="grid grid-cols-3 gap-2">
          <Input placeholder="CODE" aria-label="Promo code" value={newPromo.code} onChange={(e) => setNewPromo((s) => ({ ...s, code: e.target.value.toUpperCase() }))} className={FIELD} />
          <Input type="number" placeholder="% off" aria-label="Percent off" value={newPromo.discount_percent} onChange={(e) => setNewPromo((s) => ({ ...s, discount_percent: e.target.value }))} className={FIELD} />
          <Input type="number" placeholder="Max uses" aria-label="Max uses" value={newPromo.max_uses} onChange={(e) => setNewPromo((s) => ({ ...s, max_uses: e.target.value }))} className={FIELD} />
        </div>
        <Button variant="outline" className="w-full h-10 rounded-xl" onClick={addPromo} disabled={!newPromo.code || !newPromo.discount_percent || !newPromo.max_uses}>
          <Plus className="w-4 h-4" /> Add promo code
        </Button>
      </div>

      {sheet && (
        <TierSheet
          tier={sheet.new ? null : sheet}
          from={sheet.new ? sheet.from : null}
          tiers={tiers}
          currency={currency}
          feeMode={feeMode}
          fee={fee}
          onClose={() => setSheet(null)}
          onCreate={(body) => tierAction({ action: "create_tier", sort_order: tiers.length, ...body }, "Tier added")}
          onUpdate={(body, msg) => tierAction({ action: "update_tier", id: sheet.id, ...body }, msg || "Tier saved")}
          onDelete={() => tierAction({ action: "delete_tier", id: sheet.id }, "Tier deleted")}
        />
      )}
    </div>
  );
}

function TierCard({ t, tiers, sym, feeMode, fee, onOpen, onNext, onQuick }) {
  // "End sales" asks for a second tap (3 seconds), so a stray tap mid-sale doesn't end a tier.
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!confirmEnd) return undefined;
    const tm = setTimeout(() => setConfirmEnd(false), 3000);
    return () => clearTimeout(tm);
  }, [confirmEnd]);
  async function quick(body, msg) {
    setBusy(true);
    try { await onQuick(body, msg); } finally { setBusy(false); setConfirmEnd(false); }
  }
  const state = tierState(t);
  const s = STATUS[state];
  const qty = Number(t.quantity || 0);
  const pct = Math.min(100, Math.round((Number(t.sold || 0) / Math.max(1, qty)) * 100));
  const rule = ruleLine(t, tiers);
  const feeNote = feeMode === "pass_on" && Number(t.price) > 0 ? bookingFee(t.price, fee) : 0;
  return (
    <div className="rounded-xl border border-border/60 bg-secondary/30 hover:border-primary/40 transition-colors">
    <button type="button" onClick={onOpen} aria-label={`Edit ${t.name}`} className="w-full text-left p-3 pb-2.5">
      <div className="flex items-start gap-3">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="text-sm font-semibold truncate max-w-full">{t.name}</p>
            <span className={`text-[10px] px-1.5 py-0.5 rounded-full border shrink-0 ${s.c}`}>{s.l}</span>
            {t.door_only && (
              <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full border border-amber-500/30 bg-amber-500/10 text-amber-400 shrink-0">
                <ScanLine className="w-2.5 h-2.5" /> Door
              </span>
            )}
          </div>
          {t.description && <p className="text-xs text-muted-foreground whitespace-pre-line break-words">{t.description}</p>}
        </div>
        <div className="text-right shrink-0">
          <p className="font-heading font-semibold">{sym}{Number(t.price).toFixed(2)}</p>
          {feeNote > 0 && <p className="text-[10px] text-muted-foreground">+ {sym}{feeNote.toFixed(2)} fee</p>}
        </div>
        <Pencil className="w-3.5 h-3.5 text-muted-foreground shrink-0 mt-1" aria-hidden />
      </div>
      <div className="mt-2.5 h-1.5 rounded-full bg-white/10 overflow-hidden">
        <div className={`h-full rounded-full ${state === "sold_out" ? "bg-rose-400" : state === "ended" ? "bg-white/30" : "bg-gradient-to-r from-violet-400 to-cyan-300"}`}
          style={{ width: `${pct}%` }} />
      </div>
      <p className="mt-1.5 text-[11px] text-muted-foreground">
        {Number(t.sold || 0)} sold · {tierRemaining(t)} left of {qty}{Number(t.reserved || 0) > 0 ? ` · ${t.reserved} in checkout` : ""}
      </p>
      {rule && (
        <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-amber-400/5 border border-amber-400/15 px-2 py-1.5">
          <Zap className="w-3 h-3 text-amber-300 mt-0.5 shrink-0" />
          <p className="text-[11px] text-amber-100/90 leading-snug">{rule}</p>
        </div>
      )}
    </button>
    {/* Quick actions: the common moves without opening the sheet. */}
    <div className="flex items-center gap-1.5 px-3 pb-3 flex-wrap">
      {(state === "on_sale" || state === "waiting" || state === "scheduled") && (
        <QuickButton tone={confirmEnd ? "danger" : "default"} disabled={busy}
          onClick={() => (confirmEnd ? quick({ sales_status: "closed" }, `${t.name}: sales ended`) : setConfirmEnd(true))}>
          {confirmEnd ? "Tap to confirm" : "End sales"}
        </QuickButton>
      )}
      {(state === "waiting" || state === "scheduled") && (
        <QuickButton disabled={busy} onClick={() => quick({ open_now: true }, `${t.name} is on sale now`)}>Open now</QuickButton>
      )}
      {t.sales_status === "closed" && (
        <QuickButton disabled={busy} onClick={() => quick({ sales_status: "open" }, `${t.name} reopened`)}>Reopen</QuickButton>
      )}
      {onNext && (state === "on_sale" || state === "sold_out") && (
        <QuickButton tone="primary" disabled={busy} onClick={onNext}><Plus className="w-3 h-3" /> Next release</QuickButton>
      )}
    </div>
    </div>
  );
}

function QuickButton({ children, onClick, disabled, tone = "default" }) {
  const c = tone === "danger" ? "border-rose-400/50 bg-rose-500/15 text-rose-200"
    : tone === "primary" ? "border-primary/40 bg-primary/10 text-primary"
    : "border-border bg-white/5 text-foreground/90 hover:bg-white/10";
  return (
    <button type="button" onClick={onClick} disabled={disabled}
      className={`inline-flex items-center gap-1 h-8 px-3 rounded-lg border text-xs font-medium transition-colors disabled:opacity-50 ${c}`}>
      {children}
    </button>
  );
}

function ToggleRow({ title, desc, checked, onChange }) {
  return (
    <div className="flex items-center gap-3">
      <div className="flex-1 min-w-0">
        <p className="text-sm">{title}</p>
        {desc && <p className="text-[11px] text-muted-foreground">{desc}</p>}
      </div>
      <Switch checked={checked} onCheckedChange={onChange} aria-label={title} />
    </div>
  );
}

// Add or edit one tier: what it is, when it goes on sale, what happens then.
// `from`: a tier whose "Next release" was tapped. The new tier starts as its
// next release: next name, same line, price and size, on sale when it sells out.
function TierSheet({ tier, from = null, tiers, currency, feeMode, fee, onClose, onCreate, onUpdate, onDelete }) {
  const editing = !!tier;
  const state = editing ? tierState(tier) : null;
  // The "when" rules run once, when the tier goes on sale; after that they're history.
  const canSetRules = !editing || !tier.opened_at;
  const committed = editing ? Number(tier.sold || 0) + Number(tier.reserved || 0) : 0;
  const fromOpen = from && tierState(from) === "on_sale";
  const initialMode = !editing ? (fromOpen ? "after" : "now") : tier.opens_after_tier_id ? "after" : isFuture(tier.release_at) ? "at" : "now";
  const [f, setF] = useState(() => ({
    name: tier?.name || (from ? nextReleaseName(from.name) : ""),
    description: tier?.description || from?.description || "",
    price: tier ? String(tier.price) : from ? String(from.price) : "",
    quantity: tier ? String(tier.quantity) : from ? String(from.quantity) : "",
    left: tier ? String(tierRemaining(tier)) : "",
    qtyFrom: null,
    mode: initialMode,
    at: releaseAtToLocalInput(tier?.release_at),
    after: tier?.opens_after_tier_id || (fromOpen ? from.id : ""),
    orAt: !!(tier?.opens_after_tier_id && tier?.release_at),
    ends: tier?.end_tier_ids || [],
    stopAt: releaseAtToLocalInput(tier?.sales_end_at),
    stop: !!tier?.sales_end_at,
    hide: !!tier?.hide_until_open,
    door: !!tier?.door_only,
  }));
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setF((s) => ({ ...s, [k]: v }));
  const others = tiers.filter((x) => x.id !== tier?.id);
  const afterOptions = others.filter((x) => tierState(x) !== "ended");
  // The tier it opens after closes by itself (it sold out), so it isn't offered here.
  const endOptions = others.filter((x) => (f.mode !== "after" || x.id !== f.after)
    && (["on_sale", "waiting", "scheduled"].includes(tierState(x)) || f.ends.includes(x.id)));

  function setTotal(v) {
    const n = Number(v);
    setF((s) => ({ ...s, quantity: v, left: v === "" || !Number.isFinite(n) ? "" : String(Math.max(0, n - committed)), qtyFrom: "total" }));
  }
  function setLeft(v) {
    const n = Number(v);
    setF((s) => ({ ...s, left: v, quantity: v === "" || !Number.isFinite(n) ? "" : String(n + committed), qtyFrom: "left" }));
  }

  const releaseAt = f.mode === "at" ? localInputToReleaseAt(f.at) : f.mode === "after" && f.orAt ? localInputToReleaseAt(f.at) : null;
  const problem = (() => {
    if (!f.name.trim()) return "Give the tier a name.";
    if (!editing && (f.price === "" || f.quantity === "")) return "Add a price and how many tickets.";
    if (canSetRules && f.mode === "at" && !releaseAt) return "Pick when it goes on sale.";
    if (canSetRules && f.mode === "after" && !f.after) return "Pick the tier it opens after.";
    if (canSetRules && f.mode === "after" && f.orAt && !releaseAt) return "Pick the fallback time, or turn it off.";
    if (f.stop && !localInputToReleaseAt(f.stopAt)) return "Pick when it stops selling, or turn it off.";
    return "";
  })();

  async function save() {
    if (problem) return;
    setBusy(true);
    const salesEnd = f.stop ? localInputToReleaseAt(f.stopAt) : null;
    const rules = canSetRules ? {
      opens_after_tier_id: f.mode === "after" ? f.after : null,
      release_at: releaseAt,
      end_tier_ids: f.ends.filter((id) => f.mode !== "after" || id !== f.after),
      hide_until_open: f.mode !== "now" && f.hide,
    } : {};
    try {
      if (!editing) {
        await onCreate({
          name: f.name.trim(), description: f.description.trim() || null,
          price: Number(f.price), quantity: Number(f.quantity),
          door_only: f.door, sales_end_at: salesEnd, ...rules,
        });
        return;
      }
      const body = {};
      if (f.name.trim() !== tier.name) body.name = f.name.trim();
      if (f.description.trim() !== (tier.description || "")) body.description = f.description.trim() || null;
      if (f.door !== !!tier.door_only) body.door_only = f.door;
      const asTime = (v) => (v ? new Date(v).getTime() : null);
      if (asTime(salesEnd) !== asTime(tier.sales_end_at)) body.sales_end_at = salesEnd;
      if (f.qtyFrom === "left" && f.left !== "" && Number(f.left) !== tierRemaining(tier)) {
        // The server works the total out from the live counts (see manageTicketCatalog).
        body.remaining = Number(f.left);
        body.quantity = Number(f.quantity);
      } else if (f.qtyFrom === "total" && f.quantity !== "" && Number(f.quantity) !== Number(tier.quantity)) {
        body.quantity = Number(f.quantity);
      }
      if (canSetRules) {
        if (rules.opens_after_tier_id !== (tier.opens_after_tier_id || null)) body.opens_after_tier_id = rules.opens_after_tier_id;
        if (asTime(rules.release_at) !== asTime(tier.release_at)) body.release_at = rules.release_at;
        const sameEnds = [...rules.end_tier_ids].sort().join() === [...(tier.end_tier_ids || [])].sort().join();
        if (!sameEnds) body.end_tier_ids = rules.end_tier_ids;
        if (rules.hide_until_open !== !!tier.hide_until_open) body.hide_until_open = rules.hide_until_open;
      }
      if (Object.keys(body).length === 0) { onClose(); return; }
      await onUpdate(body);
    } finally {
      setBusy(false);
    }
  }

  const sheetNode = (
    <div className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-black/60" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={editing ? "Edit tier" : "New tier"}
        className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-t-3xl sm:rounded-3xl border border-border bg-card p-5 pb-[calc(20px+env(safe-area-inset-bottom))] space-y-5"
        onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="font-heading font-semibold text-lg">{editing ? "Edit tier" : "New tier"}</h3>
            {editing && <p className={`text-[11px] ${STATUS[state].c.split(" ")[0]}`}>{STATUS[state].l}{tier.opened_at && state === "on_sale" ? ` since ${formatReleaseAt(tier.opened_at)}` : ""}</p>}
          </div>
          <button type="button" onClick={onClose} className="w-8 h-8 rounded-full bg-white/5 flex items-center justify-center shrink-0" aria-label="Close">
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* What it is */}
        <div className="space-y-3">
          <div>
            <label htmlFor="tier-name" className="block text-[11px] font-medium text-muted-foreground mb-1.5">Name</label>
            <Input id="tier-name" value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="Second Release" className={FIELD} />
          </div>
          <div>
            <label htmlFor="tier-desc" className="block text-[11px] font-medium text-muted-foreground mb-1.5">Short line under the name (optional)</label>
            <Input id="tier-desc" value={f.description} maxLength={280} onChange={(e) => set("description", e.target.value)} placeholder="e.g. 11:00–11:45 entry, or includes a drink" className={FIELD} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="tier-price" className="block text-[11px] font-medium text-muted-foreground mb-1.5">Price</label>
              <Input id="tier-price" type="number" inputMode="decimal" disabled={editing} value={f.price} onChange={(e) => set("price", e.target.value)} placeholder="30" className={FIELD} />
              <p className="text-[11px] text-muted-foreground mt-1">{editing ? "A tier's price can't change." : feeMode === "absorb" ? "Buyers pay exactly this." : "The booking fee is added at checkout."}</p>
            </div>
            {editing ? (
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="tier-left" className="block text-[11px] font-medium text-muted-foreground mb-1.5">Left</label>
                  <Input id="tier-left" type="number" min={0} inputMode="numeric" value={f.left} onChange={(e) => setLeft(e.target.value)} className={FIELD} />
                </div>
                <div>
                  <label htmlFor="tier-total" className="block text-[11px] font-medium text-muted-foreground mb-1.5">Total</label>
                  <Input id="tier-total" type="number" min={committed} inputMode="numeric" value={f.quantity} onChange={(e) => setTotal(e.target.value)} className={FIELD} />
                </div>
                <p className="col-span-2 text-[11px] text-muted-foreground -mt-1">{Number(tier.sold || 0)} sold{Number(tier.reserved || 0) > 0 ? ` · ${tier.reserved} in checkout` : ""}</p>
              </div>
            ) : (
              <div>
                <label htmlFor="tier-qty" className="block text-[11px] font-medium text-muted-foreground mb-1.5">Tickets</label>
                <Input id="tier-qty" type="number" inputMode="numeric" value={f.quantity} onChange={(e) => set("quantity", e.target.value)} placeholder="200" className={FIELD} />
              </div>
            )}
          </div>
          {!editing && <TierPriceWarning price={f.price} currency={currency} feeMode={feeMode} fee={fee} />}
        </div>

        {/* When it goes on sale */}
        {canSetRules ? (
          <div className="space-y-3">
            <p className="text-sm font-semibold flex items-center gap-2"><Clock className="w-4 h-4 text-primary" /> When does it go on sale?</p>
            <div role="radiogroup" aria-label="When does it go on sale" className="grid grid-cols-3 gap-1 p-1 rounded-xl bg-secondary/60 border border-border">
              {[{ v: "now", l: "Right away" }, { v: "at", l: "Date & time" }, { v: "after", l: "After a tier sells out" }].map((o) => (
                <button key={o.v} type="button" role="radio" aria-checked={f.mode === o.v} onClick={() => set("mode", o.v)}
                  className={`rounded-lg px-1.5 py-2 text-xs font-medium leading-tight transition-colors ${f.mode === o.v ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}>
                  {o.l}
                </button>
              ))}
            </div>
            {f.mode === "at" && (
              <div>
                <label htmlFor="tier-at" className="block text-[11px] font-medium text-muted-foreground mb-1.5">On sale from (your time)</label>
                <input id="tier-at" type="datetime-local" value={f.at} onChange={(e) => set("at", e.target.value)} className={DATETIME_INPUT} />
              </div>
            )}
            {f.mode === "after" && (
              <div className="space-y-3">
                <div>
                  <label htmlFor="tier-after" className="block text-[11px] font-medium text-muted-foreground mb-1.5">Opens the moment this tier sells out</label>
                  <select id="tier-after" value={f.after} onChange={(e) => set("after", e.target.value)}
                    className="w-full h-11 rounded-xl border border-border bg-secondary/50 px-3 text-sm">
                    <option value="">Choose a tier…</option>
                    {afterOptions.map((x) => <option key={x.id} value={x.id}>{tierLabel(x)}</option>)}
                  </select>
                </div>
                <ToggleRow title="Or at a set time" desc="Whichever comes first" checked={f.orAt} onChange={(v) => set("orAt", v)} />
                {f.orAt && <input type="datetime-local" aria-label="Fallback time" value={f.at} onChange={(e) => set("at", e.target.value)} className={DATETIME_INPUT} />}
              </div>
            )}
            {f.mode !== "now" && (
              <ToggleRow title="Hide it until it goes on sale"
                desc={f.hide ? "Guests won't see this tier or its price before then." : "Guests see it as “Up next” with its price, but can't buy it yet."}
                checked={f.hide} onChange={(v) => set("hide", v)} />
            )}
          </div>
        ) : (
          <p className="text-[11px] text-muted-foreground flex items-center gap-1.5"><Clock className="w-3.5 h-3.5" /> This tier is already on sale, so its release rules have run.</p>
        )}

        {/* What happens when it opens */}
        {canSetRules && endOptions.length > 0 && (
          <div className="space-y-2">
            <p className="text-sm font-semibold flex items-center gap-2"><Zap className="w-4 h-4 text-amber-300" /> When it goes on sale, end these tiers</p>
            {endOptions.map((x) => {
              const on = f.ends.includes(x.id);
              return (
                <button key={x.id} type="button" role="checkbox" aria-checked={on}
                  onClick={() => set("ends", on ? f.ends.filter((i) => i !== x.id) : [...f.ends, x.id])}
                  className={`w-full flex items-center gap-3 rounded-xl border px-3 py-2.5 text-left ${on ? "border-primary bg-primary/10" : "border-border bg-secondary/30"}`}>
                  <span className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 ${on ? "bg-primary border-primary" : "border-white/30"}`}>
                    {on && <Check className="w-3.5 h-3.5 text-white" />}
                  </span>
                  <span className="flex-1 min-w-0 text-sm truncate">{tierLabel(x)}</span>
                  <span className="text-xs text-muted-foreground shrink-0">{tierRemaining(x)} left</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="space-y-3">
          <ToggleRow title="Stop selling at a set time" desc="e.g. end online sales when doors open" checked={f.stop} onChange={(v) => set("stop", v)} />
          {f.stop && <input type="datetime-local" aria-label="Stop selling at" value={f.stopAt} onChange={(e) => set("stopAt", e.target.value)} className={DATETIME_INPUT} />}
          <ToggleRow title="Door only" desc="Hidden from the event page; sold only through the scanner's door QR." checked={f.door} onChange={(v) => set("door", v)} />
        </div>

        {problem && (f.name || editing) && <p className="text-xs text-amber-300">{problem}</p>}
        <Button className="w-full h-12 rounded-xl font-semibold" disabled={!!problem || busy} onClick={save}>
          {busy ? "Saving..." : editing ? "Save tier" : "Add tier"}
        </Button>

        {editing && (
          <div className="grid grid-cols-2 gap-2">
            {(state === "waiting" || state === "scheduled") && (
              <Button variant="outline" className="rounded-xl" disabled={busy} onClick={() => onUpdate({ open_now: true }, "Tier is on sale now")}>Put on sale now</Button>
            )}
            {state === "ended" && tier.sales_status === "closed" ? (
              <Button variant="outline" className="rounded-xl" disabled={busy} onClick={() => onUpdate({ sales_status: "open" }, "Tier reopened")}>Reopen</Button>
            ) : (state === "on_sale" || state === "waiting" || state === "scheduled") && (
              <Button variant="outline" className="rounded-xl" disabled={busy} onClick={() => onUpdate({ sales_status: "closed" }, "Sales ended")}>
                <EyeOff className="w-4 h-4" /> End sales
              </Button>
            )}
            <Button variant="ghost" className="rounded-xl text-destructive hover:text-destructive col-span-full" disabled={busy || committed > 0}
              onClick={() => { if (window.confirm(`Delete ${tier.name}?`)) onDelete(); }}>
              <Trash2 className="w-4 h-4" /> {committed > 0 ? "Can't delete: tickets sold" : "Delete tier"}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
  return createPortal(sheetNode, document.body);
}
