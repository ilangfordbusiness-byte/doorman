import { currencySymbol } from "@/lib/money";
import TierPriceWarning from "@/components/TierPriceWarning";
import { useState, useEffect } from "react";
import { tierRemaining, tierScheduled, formatReleaseAt, releaseAtToLocalInput, localInputToReleaseAt } from "@/lib/tiers";
import { Link } from "react-router-dom";
import { api } from "@/api/data";
import { Ticket, Tag, Plus, Trash2, Loader2, BarChart3, Pencil, Check, X, Clock, ScanLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";
import { bookingFee } from "@/lib/fees";

// Same look as the shadcn <Input>, on a native element (datetime-local).
const DATETIME_INPUT = "flex w-full rounded-md border border-input bg-transparent px-3 py-1 text-base shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:text-sm";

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
  const [newTier, setNewTier] = useState({ name: "", description: "", price: "", quantity: "", release_at: "", door_only: false });
  const [newPromo, setNewPromo] = useState({ code: "", discount_percent: "", max_uses: "" });
  const [editing, setEditing] = useState(null); // tier id whose name/description is being edited
  // quantity (total) and left are two views of one number: typing in either
  // fills the other in. qtyFrom says which one the host typed in last, and so
  // which one is saved (left goes to the server as `remaining`).
  const [editValue, setEditValue] = useState({ name: "", description: "", quantity: "", left: "", qtyFrom: null, door_only: false });
  const [scheduling, setScheduling] = useState(null); // tier id whose release is being edited
  const [scheduleValue, setScheduleValue] = useState(""); // datetime-local, browser zone

  useEffect(() => { load(); }, [eventId]);

  async function load() {
    setLoading(true);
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

  async function addTier() {
    if (!newTier.name || !newTier.price || !newTier.quantity) {
      toast({ title: "Fill in all tier fields" });
      return;
    }
    try {
      const res = await api.functions.invoke("manageTicketCatalog", {
        action: "create_tier",
        event_id: eventId,
        name: newTier.name,
        description: newTier.description.trim() || null,
        price: Number(newTier.price),
        quantity: Number(newTier.quantity),
        sort_order: tiers.length,
        // Door tier: hidden from the event page, sold only via the scanner QR.
        door_only: newTier.door_only,
        // Optional scheduled release; null = on sale as soon as it's created.
        release_at: localInputToReleaseAt(newTier.release_at),
      });
      if (res.data?.error) throw new Error(res.data.error);
      setNewTier({ name: "", description: "", price: "", quantity: "", release_at: "", door_only: false });
      await load();
      toast({ title: newTier.release_at ? "Tier added — release scheduled" : "Tier added" });
    } catch (e) {
      console.error("TicketTier create failed:", e);
      toast({ title: "Couldn't save tier", description: e?.message || "Only the event host can add tiers.", variant: "destructive" });
    }
  }

  // Schedule, move, or clear a tier's release. An empty input (or a time that
  // has already passed) puts the tier on sale now.
  async function saveSchedule(t) {
    const release_at = localInputToReleaseAt(scheduleValue);
    setScheduling(null);
    // Compare as instants: the DB echoes timestamps in a different textual form.
    const asTime = (v) => (v ? new Date(v).getTime() : null);
    if (asTime(release_at) === asTime(t.release_at)) return;
    try {
      const res = await api.functions.invoke("manageTicketCatalog", {
        action: "update_tier",
        event_id: eventId,
        id: t.id,
        release_at,
      });
      if (res.data?.error) throw new Error(res.data.error);
      await load();
      const scheduled = release_at && new Date(release_at).getTime() > Date.now();
      toast({ title: scheduled ? `Release scheduled for ${formatReleaseAt(release_at)}` : "Tier is on sale now" });
    } catch (e) {
      console.error("TicketTier schedule update failed:", e);
      toast({ title: "Couldn't update release time", description: e?.message || "Only the event host can edit tiers.", variant: "destructive" });
    }
  }

  async function removeTier(tid) {
    try {
      const res = await api.functions.invoke("manageTicketCatalog", {
        action: "delete_tier",
        event_id: eventId,
        id: tid,
      });
      if (res.data?.error) throw new Error(res.data.error);
      await load();
    } catch (e) {
      console.error("TicketTier delete failed:", e);
      toast({ title: "Couldn't delete tier", description: e?.message || "Only the event host can delete tiers.", variant: "destructive" });
    }
  }

  async function setTierStatus(t, status) {
    try {
      const res = await api.functions.invoke("manageTicketCatalog", {
        action: "update_tier",
        event_id: eventId,
        id: t.id,
        sales_status: status,
      });
      if (res.data?.error) throw new Error(res.data.error);
      await load();
      toast({ title: status === "open" ? "Tier reopened" : "Tier marked sold out" });
    } catch (e) {
      console.error("TicketTier status update failed:", e);
      toast({ title: "Couldn't update tier", description: e?.message || "Only the event host can edit tiers.", variant: "destructive" });
    }
  }

  function startEdit(t) {
    setEditing(t.id);
    setEditValue({
      name: t.name, description: t.description || "",
      quantity: String(t.quantity ?? ""), left: String(tierRemaining(t)), qtyFrom: null,
      door_only: !!t.door_only,
    });
  }

  // Sold plus held by a checkout in progress: the floor for a tier's total.
  function committedOf(t) {
    return Number(t.sold || 0) + Number(t.reserved || 0);
  }

  function setEditTotal(t, v) {
    const n = Number(v);
    const left = v === "" || !Number.isFinite(n) ? "" : String(Math.max(0, n - committedOf(t)));
    setEditValue((s) => ({ ...s, quantity: v, left, qtyFrom: "total" }));
  }

  function setEditLeft(t, v) {
    const n = Number(v);
    const quantity = v === "" || !Number.isFinite(n) ? "" : String(n + committedOf(t));
    setEditValue((s) => ({ ...s, left: v, quantity, qtyFrom: "left" }));
  }

  async function saveEdit(t) {
    const name = editValue.name.trim();
    const description = editValue.description.trim();
    const committed = committedOf(t);
    const byLeft = editValue.qtyFrom === "left" && editValue.left !== "";
    const left = byLeft ? Number(editValue.left) : null;
    const qty = editValue.quantity === "" ? null : Number(editValue.quantity);
    setEditing(null);
    if (!name) return;
    if (byLeft && (!Number.isInteger(left) || left < 0)) {
      toast({ title: "Tickets left must be a whole number", variant: "destructive" });
      return;
    }
    if (qty !== null && (!Number.isInteger(qty) || qty < 0)) {
      toast({ title: "Quantity must be a whole number", variant: "destructive" });
      return;
    }
    if (qty !== null && qty < committed) {
      toast({ title: `Quantity can't be below ${committed}`, description: "That many are already sold or in checkout.", variant: "destructive" });
      return;
    }
    const patch = {};
    if (name !== t.name) patch.name = name;
    if (description !== (t.description || "")) patch.description = description || null;
    if (byLeft) {
      // The server works the total out again from the live counts, so a sale
      // made while the host was typing still leaves exactly this many.
      if (left !== tierRemaining(t)) { patch.remaining = left; patch.quantity = qty; }
    } else if (qty !== null && qty !== Number(t.quantity)) {
      patch.quantity = qty;
    }
    if (!!editValue.door_only !== !!t.door_only) patch.door_only = !!editValue.door_only;
    if (Object.keys(patch).length === 0) return;
    try {
      const res = await api.functions.invoke("manageTicketCatalog", {
        action: "update_tier",
        event_id: eventId,
        id: t.id,
        ...patch,
      });
      if (res.data?.error) throw new Error(res.data.error);
      await load();
      toast({ title: "Tier updated" });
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
      const res = await api.functions.invoke("manageTicketCatalog", {
        action: "create_promo",
        event_id: eventId,
        code: newPromo.code.trim(),
        discount_percent: Number(newPromo.discount_percent),
        max_uses: Number(newPromo.max_uses),
      });
      if (res.data?.error) throw new Error(res.data.error);
      setNewPromo({ code: "", discount_percent: "", max_uses: "" });
      await load();
      toast({ title: "Promo code added" });
    } catch (e) {
      console.error("PromoCode create failed:", e);
      toast({ title: "Couldn't save promo code", description: e?.message || "Only the event host can add promo codes.", variant: "destructive" });
    }
  }

  async function removePromo(pid) {
    try {
      const res = await api.functions.invoke("manageTicketCatalog", {
        action: "delete_promo",
        event_id: eventId,
        id: pid,
      });
      if (res.data?.error) throw new Error(res.data.error);
      await load();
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

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h3 className="font-heading font-semibold text-sm flex items-center gap-2"><Ticket className="w-4 h-4" /> Ticket Tiers</h3>
        <Link to={`/event/${eventId}/analytics`}>
          <Button variant="outline" size="sm" className="rounded-lg text-xs gap-1.5">
            <BarChart3 className="w-3.5 h-3.5" /> Analytics
          </Button>
        </Link>
      </div>

      <div className="space-y-2">
        {tiers.map((t) => {
          const manuallyClosed = t.sales_status === "closed";
          const naturallyOut = Number(t.sold || 0) >= Number(t.quantity || 0);
          const scheduled = tierScheduled(t);
          return (
          <div key={t.id} className="bg-secondary/40 rounded-xl p-3 border border-border/50 flex items-center gap-3">
            <div className="flex-1 min-w-0">
              {editing === t.id ? (
                <div className="space-y-1.5 mb-1">
                  <div className="flex items-center gap-1.5">
                    <Input autoFocus value={editValue.name} onChange={(e) => setEditValue((s) => ({ ...s, name: e.target.value }))}
                      onKeyDown={(e) => { if (e.key === "Enter") saveEdit(t); if (e.key === "Escape") setEditing(null); }}
                      placeholder="Tier name" className="h-8 text-sm" />
                    <button onClick={() => saveEdit(t)} className="text-emerald-400 hover:text-emerald-300 shrink-0" aria-label="Save tier"><Check className="w-4 h-4" /></button>
                    <button onClick={() => setEditing(null)} className="text-muted-foreground hover:text-foreground shrink-0" aria-label="Cancel"><X className="w-4 h-4" /></button>
                  </div>
                  <textarea value={editValue.description} onChange={(e) => setEditValue((s) => ({ ...s, description: e.target.value }))}
                    onKeyDown={(e) => { if (e.key === "Escape") setEditing(null); }}
                    placeholder="Description (optional) — e.g. Includes a welcome drink" maxLength={280} rows={2}
                    className="flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-base shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:text-sm resize-none" />
                  <div className="flex items-end gap-2">
                    <label className="space-y-0.5">
                      <span className="block text-[10px] uppercase tracking-wider text-muted-foreground">Tickets left</span>
                      <Input type="number" min={0} inputMode="numeric" aria-label="Tickets left"
                        value={editValue.left}
                        onChange={(e) => setEditLeft(t, e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") saveEdit(t); if (e.key === "Escape") setEditing(null); }}
                        className="h-8 text-sm w-24" />
                    </label>
                    <label className="space-y-0.5">
                      <span className="block text-[10px] uppercase tracking-wider text-muted-foreground">Total</span>
                      <Input type="number" min={committedOf(t)} inputMode="numeric" aria-label="Total tickets"
                        value={editValue.quantity}
                        onChange={(e) => setEditTotal(t, e.target.value)}
                        onKeyDown={(e) => { if (e.key === "Enter") saveEdit(t); if (e.key === "Escape") setEditing(null); }}
                        className="h-8 text-sm w-24" />
                    </label>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {Number(t.sold || 0)} sold{Number(t.reserved || 0) > 0 ? ` · ${t.reserved} in checkout` : ""}
                    {" · "}type how many you want left, or a new total
                  </p>
                  <label className="flex items-start gap-2 text-xs cursor-pointer select-none">
                    <input type="checkbox" checked={!!editValue.door_only}
                      onChange={(e) => setEditValue((s) => ({ ...s, door_only: e.target.checked }))}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-amber-500" />
                    <span><span className="font-medium">Door only</span> — hidden from the event page, sold only via the scanner's door QR.</span>
                  </label>
                </div>
              ) : (
                <>
                  <p className="text-sm font-medium flex items-center gap-1.5">
                    <span className="truncate">{t.name}</span>
                    {t.door_only && (
                      <span className="shrink-0 inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[9px] font-mono uppercase tracking-wider text-amber-400">
                        <ScanLine className="w-2.5 h-2.5" /> Door
                      </span>
                    )}
                    <button onClick={() => startEdit(t)}
                      className="text-muted-foreground hover:text-foreground shrink-0" aria-label="Edit tier">
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                  </p>
                  {t.door_only && <p className="text-[11px] text-amber-400/80">Hidden from the event page — sold only through the scanner's door QR.</p>}
                  {t.description && <p className="text-xs text-muted-foreground whitespace-pre-line break-words">{t.description}</p>}
                </>
              )}
              <p className="text-xs text-muted-foreground">
                {sym}{Number(t.price).toFixed(2)}
                {feeMode === "pass_on" && Number(t.price) > 0 && bookingFee(t.price, fee) > 0 && ` (+ ${sym}${bookingFee(t.price, fee).toFixed(2)} booking fee at checkout)`}
                {" · "}{tierRemaining(t)} left{Number(t.reserved || 0) > 0 ? ` · ${t.reserved} in checkout` : ""}
                {t.sales_status !== "open" && <span className="text-destructive"> · Sold out</span>}
                {scheduled && <span className="text-amber-400"> · On sale {formatReleaseAt(t.release_at)}</span>}
              </p>
              {scheduling === t.id && (
                <div className="mt-2 space-y-1">
                  <div className="flex items-center gap-1.5">
                    <input type="datetime-local" autoFocus value={scheduleValue} onChange={(e) => setScheduleValue(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter") saveSchedule(t); if (e.key === "Escape") setScheduling(null); }}
                      className={`${DATETIME_INPUT} h-8 text-xs`} aria-label="Release time" />
                    <button onClick={() => saveSchedule(t)} className="text-emerald-400 hover:text-emerald-300 shrink-0" aria-label="Save release time"><Check className="w-4 h-4" /></button>
                    <button onClick={() => setScheduling(null)} className="text-muted-foreground hover:text-foreground shrink-0" aria-label="Cancel"><X className="w-4 h-4" /></button>
                  </div>
                  <p className="text-[11px] text-muted-foreground">When this tier goes on sale (your local time). Leave empty to put it on sale now.</p>
                </div>
              )}
            </div>
            <button
              onClick={() => { setScheduling(scheduling === t.id ? null : t.id); setScheduleValue(releaseAtToLocalInput(t.release_at)); }}
              className={`${scheduled ? "text-amber-400 hover:text-amber-300" : "text-muted-foreground hover:text-foreground"} transition-colors`}
              aria-label={scheduled ? "Change scheduled release" : "Schedule release"} title={scheduled ? "Change scheduled release" : "Schedule release"}>
              <Clock className="w-4 h-4" />
            </button>
            {manuallyClosed ? (
              <Button variant="outline" size="sm" className="rounded-lg text-xs h-8" onClick={() => setTierStatus(t, "open")}>
                Reopen
              </Button>
            ) : !naturallyOut ? (
              <Button variant="outline" size="sm" className="rounded-lg text-xs h-8" onClick={() => setTierStatus(t, "closed")}>
                End sales
              </Button>
            ) : null}
            <button onClick={() => removeTier(t.id)} className="text-muted-foreground hover:text-destructive transition-colors">
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
          );
        })}
        {tiers.length === 0 && <p className="text-xs text-muted-foreground">No tiers yet — add one below. Leave blank to keep the event free.</p>}
      </div>
      {stripeActive === false ? (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-amber-400 text-xs leading-relaxed">
          Ticket money is paid straight to your Stripe account, so payment setup must be finished
          before you can sell tickets.{" "}
          <Link to="/profile" className="underline font-semibold">Finish Stripe setup</Link>.
        </div>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-2">
            <Input placeholder="Tier name" value={newTier.name} onChange={(e) => setNewTier((s) => ({ ...s, name: e.target.value }))} className="h-10" />
            <Input type="number" placeholder="Price" value={newTier.price} onChange={(e) => setNewTier((s) => ({ ...s, price: e.target.value }))} className="h-10" />
            <Input type="number" placeholder="Qty" value={newTier.quantity} onChange={(e) => setNewTier((s) => ({ ...s, quantity: e.target.value }))} className="h-10" />
          </div>
          <TierPriceWarning price={newTier.price} currency={currency} feeMode={feeMode} fee={fee} />
          <textarea placeholder="Description (optional) — e.g. Includes a welcome drink" value={newTier.description}
            onChange={(e) => setNewTier((s) => ({ ...s, description: e.target.value }))} maxLength={280} rows={2}
            className="flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-base shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring md:text-sm resize-none" />
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <Clock className="w-4 h-4 text-muted-foreground shrink-0" />
              <input type="datetime-local" value={newTier.release_at} onChange={(e) => setNewTier((s) => ({ ...s, release_at: e.target.value }))} className={`${DATETIME_INPUT} h-10`} aria-label="Schedule release (optional)" />
            </div>
            <p className="text-[11px] text-muted-foreground">Optional: schedule when this tier goes on sale (your local time). Leave empty to sell right away.</p>
          </div>
          <label className="flex items-start gap-2 text-sm cursor-pointer select-none">
            <input type="checkbox" checked={newTier.door_only}
              onChange={(e) => setNewTier((s) => ({ ...s, door_only: e.target.checked }))}
              className="mt-0.5 h-4 w-4 shrink-0 accent-amber-500" />
            <span className="flex items-center gap-1.5">
              <ScanLine className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              <span><span className="font-medium">Door only</span> — hidden from the event page. Sold only through the scanner's door QR, so it won't affect your online sales.</span>
            </span>
          </label>
          <Button className="w-full h-10 rounded-xl" onClick={addTier} disabled={!newTier.name || newTier.price === "" || newTier.quantity === ""}>
            <Plus className="w-4 h-4" /> Add Tier
          </Button>
          <p className="text-[11px] text-muted-foreground">Click <span className="font-medium text-foreground">Add Tier</span> to save each tier — tiers save instantly, not on “Save Changes”.</p>
        </>
      )}

      <h3 className="font-heading font-semibold text-sm flex items-center gap-2 pt-2"><Tag className="w-4 h-4" /> Promo Codes</h3>
      <div className="space-y-2">
        {promos.map((p) => (
          <div key={p.id} className="bg-secondary/40 rounded-xl p-3 border border-border/50 flex items-center gap-3">
            <div className="flex-1">
              <p className="text-sm font-medium font-mono">{p.code}</p>
              <p className="text-xs text-muted-foreground">
                {p.discount_percent}% off · {p.used_count || 0}/{p.max_uses} used · {sym}{Number(p.total_discount_given || 0).toFixed(2)} given
                {p.status === "exhausted" && <span className="text-amber-400"> · Maxed</span>}
              </p>
            </div>
            <button onClick={() => removePromo(p.id)} className="text-muted-foreground hover:text-destructive transition-colors">
              <Trash2 className="w-4 h-4" />
            </button>
          </div>
        ))}
        {promos.length === 0 && <p className="text-xs text-muted-foreground">No promo codes yet.</p>}
      </div>
      <div className="grid grid-cols-3 gap-2">
        <Input placeholder="CODE" value={newPromo.code} onChange={(e) => setNewPromo((s) => ({ ...s, code: e.target.value.toUpperCase() }))} className="h-10" />
        <Input type="number" placeholder="% off" value={newPromo.discount_percent} onChange={(e) => setNewPromo((s) => ({ ...s, discount_percent: e.target.value }))} className="h-10" />
        <Input type="number" placeholder="Max uses" value={newPromo.max_uses} onChange={(e) => setNewPromo((s) => ({ ...s, max_uses: e.target.value }))} className="h-10" />
      </div>
      <Button className="w-full h-10 rounded-xl" onClick={addPromo} disabled={!newPromo.code || !newPromo.discount_percent || !newPromo.max_uses}>
        <Plus className="w-4 h-4" /> Add Promo Code
      </Button>
    </div>
  );
}