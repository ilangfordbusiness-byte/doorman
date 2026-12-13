import { EVENT_CURRENCIES } from "@/lib/money";
import { feeLabel } from "@/lib/fees";
import { useEventFee } from "@/hooks/useEventFee";
import TimeZoneSelect from "@/components/TimeZoneSelect";
import { DEFAULT_TZ } from "@/lib/eventTime";
import { useState, useEffect, useRef } from "react";
import CoverPicker from "../components/CoverPicker";
import CoverPhotoUpload from "../components/CoverPhotoUpload";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@/api/data";
import { ArrowLeft, Ticket, AtSign, UserPlus, ScanLine, MapPinOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import HomeButton from "@/components/HomeButton";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { useToast } from "@/components/ui/use-toast";
import LoadingSpinner from "../components/LoadingSpinner";
import TicketingPanel from "../components/TicketingPanel";
import { useStripeStatus } from "@/hooks/useStripeStatus";
import { useBusinessStripeStatus } from "@/hooks/useBusinessStripeStatus";
import { getLinkDomain } from "@/lib/appUrl";
import { cleanName, eventSlugError, isNameTakenError, isNameFormatError, wantsEventSlugField, EVENT_SLUG_FIELD_ID, EVENT_SLUG_HINT, NAME_TAKEN } from "@/lib/shortLinks";

export default function EditEvent() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [coverId, setCoverId] = useState("");
  const [coverPreview, setCoverPreview] = useState(null);
  const [original, setOriginal] = useState(null);
  // Short link name (/e/<slug>). Kept out of `form` so it is only sent when
  // the host changes it.
  const [slug, setSlug] = useState("");
  const [slugError, setSlugError] = useState("");
  // Payout-readiness for the ticketing panel: business events route through the
  // business account (or its owner, per stripe_mode); personal events through
  // the host's own account. Server enforces the same rule on tier creation.
  const { connected: personalConnected, active: personalActive } = useStripeStatus();
  const { connected: businessConnected, active: businessActive } =
    useBusinessStripeStatus(original?.business_id);
  const stripeActive = original?.business_id
    ? (businessConnected === null ? null : businessActive)
    : (personalConnected === null ? null : personalActive);
  const [form, setForm] = useState({
    title: "",
    date: "",
    start_time: "",
    end_time: "",
    timezone: DEFAULT_TZ,
    venue_name: "",
    address: "",
    dress_code: "",
    description: "",
    entry_notes: "",
    host_notes: "",
    is_public: false,
    discoverable: false,
    plus_one_allowed: false,
    live_qr: false,
    hide_location_until_approved: false,
    capacity: "",
    is_paid: false,
    currency: "gbp",
    fee_mode: "absorb",
    visibility: "show_names",
    instagram: "",
  });

  // This event's platform fee: its own (set by an admin) or the default. The
  // host only sees it; there is nothing here to change it.
  const { fee } = useEventFee({
    currency: form.currency,
    fee_percent: original?.fee_percent,
    fee_fixed_minor: original?.fee_fixed_minor,
  });

  useEffect(() => {
    loadEvent();
  }, [id]);

  async function loadEvent() {
    try {
      const events = await api.entities.Event.filter({ id });
      if (!events.length) return navigate("/");
      const evt = events[0];
      // Host, accepted co-hosts, business managers (owner + team) and admins.
      if (!evt.can_manage) return navigate(`/event/${id}`);

      setOriginal(evt);
      setSlug(evt.slug || "");

      // Parse cover
      if (evt.cover_image?.startsWith("__cover__")) {
        setCoverId(evt.cover_image.replace("__cover__", ""));
      } else if (evt.cover_image) {
        setCoverPreview(evt.cover_image);
      }

      setForm({
        title: evt.title || "",
        date: evt.date || "",
        start_time: evt.start_time || "",
        end_time: evt.end_time || "",
        timezone: evt.timezone || DEFAULT_TZ,
        venue_name: evt.venue_name || "",
        address: evt.address || "",
        dress_code: evt.dress_code || "",
        description: evt.description || "",
        entry_notes: evt.entry_notes || "",
        host_notes: evt.host_notes || "",
        is_public: evt.is_public || false,
        discoverable: evt.discoverable || false,
        plus_one_allowed: evt.plus_one_allowed || false,
        live_qr: evt.live_qr || false,
        hide_location_until_approved: evt.hide_location_until_approved || false,
        capacity: evt.capacity ? String(evt.capacity) : "",
        is_paid: evt.is_paid || false,
        currency: evt.currency || "gbp",
        fee_mode: evt.fee_mode || "absorb",
        visibility: evt.visibility || "show_names",
        instagram: evt.instagram || "",
      });
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }

  // A link that ends in #short-link (the promoters page sends hosts here with
  // it) opens the form at the short link field: in view, and focused.
  const slugInputRef = useRef(null);
  const atSlugField = wantsEventSlugField(location.hash);
  useEffect(() => {
    if (loading || !original || !atSlugField) return;
    const el = slugInputRef.current;
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    el.focus({ preventScroll: true });
  }, [loading, original, atSlugField]);

  function updateForm(field, value) {
    setForm((prev) => ({ ...prev, [field]: value }));
    if (error) setError("");
  }

  function handleCoverPhoto(url) {
    setCoverPreview(url);
    if (url) setCoverId("");
  }

  // EventDetails links here with `state.from = "event"`, and the promoters page
  // with `state.from = "promoters"` (back to the promoters). Going back in history
  // returns to that page instead of pushing a second copy of it, so its own back
  // arrow (navigate(-1)) leads out to the hub rather than bouncing into this form.
  function returnToEvent() {
    if (location.state?.from === "event" || location.state?.from === "promoters") navigate(-1);
    else navigate(`/event/${id}`, { replace: true });
  }

  async function handleSave() {
    if (!form.title || !form.date || !form.start_time) {
      setError("Please fill in the event name, date, and start time.");
      return;
    }

    const newSlug = cleanName(slug);
    const slugChanged = newSlug !== (original?.slug || "");
    if (slugChanged && eventSlugError(newSlug)) {
      setSlugError(EVENT_SLUG_HINT);
      setError("Please fix the short link name.");
      return;
    }

    setSaving(true);
    let cover_image = "";

    if (coverId) {
      cover_image = `__cover__${coverId}`;
    } else if (coverPreview) {
      cover_image = coverPreview;
    }

    try {
      await api.entities.Event.update(id, {
        ...form,
        instagram: form.instagram.trim().replace(/^@/, ""),
        cover_image,
        capacity: form.capacity ? Number(form.capacity) : null,
        ...(slugChanged ? { slug: newSlug } : {}),
      });
    } catch (e) {
      // The database has the last word on the short link name (unique across
      // all events). Nothing was saved: keep the form open with the reason.
      setSaving(false);
      if (isNameTakenError(e)) {
        setSlugError(NAME_TAKEN);
        setError("That short link name is taken. Choose another one.");
      } else if (isNameFormatError(e)) {
        setSlugError(EVENT_SLUG_HINT);
        setError("Please fix the short link name.");
      } else {
        setError("Couldn't save your changes. Please try again.");
      }
      return;
    }

    // Switched a free event from private → public: auto-approve pending requests
    if (!form.is_paid && form.is_public && original && !original.is_public) {
      try {
        const pending = await api.entities.GuestlistEntry.filter({ event_id: id, status: "requested" });
        if (pending.length) {
          await api.entities.GuestlistEntry.bulkUpdate(
            pending.map((e) => ({ id: e.id, status: "approved", qr_secret: crypto.randomUUID() }))
          );
          toast({ title: `${pending.length} pending request(s) auto-approved` });
        }
      } catch {}
    }

    toast({ title: "Event updated!" });
    // The details page caches this event for 30s; drop it so the edit is visible on return.
    queryClient.invalidateQueries({ queryKey: ["event", id] });
    returnToEvent();
  }

  if (loading) return <LoadingSpinner fullScreen />;
  if (!original) return (
    <div className="max-w-lg mx-auto px-4 pt-10 text-center">
      <p className="text-sm text-muted-foreground">Couldn't load this event.</p>
      <Button className="mt-4" onClick={returnToEvent}>Back to event</Button>
    </div>
  );

  return (
    <div className="max-w-lg mx-auto px-4 pt-4 pb-8">
      <div className="flex items-center gap-3 mb-6">
        <Button variant="ghost" size="icon" className="rounded-full" onClick={returnToEvent}>
          <ArrowLeft className="w-5 h-5" />
        </Button>
        <h1 className="font-heading font-bold text-xl flex-1">Edit Event</h1>
        <HomeButton />
      </div>

      <div className="space-y-5">
        {error && (
          <div className="bg-destructive/10 border border-destructive/30 rounded-xl px-4 py-3">
            <p className="text-sm text-destructive font-medium">{error}</p>
          </div>
        )}

        <CoverPicker
          value={coverId}
          onChange={(id) => { setCoverId(id); setCoverPreview(null); }}
          title={form.title}
        />

        <CoverPhotoUpload value={coverPreview} onChange={handleCoverPhoto} />

        <div>
          <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Event Name <span className="text-destructive">*</span></Label>
          <Input value={form.title} onChange={(e) => updateForm("title", e.target.value)} className="bg-secondary/50 border-border h-12 rounded-xl font-medium" />
        </div>

        {/* Short link name */}
        <div>
          <Label htmlFor={EVENT_SLUG_FIELD_ID} className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Short link (optional)</Label>
          <div className={`flex items-center bg-secondary/50 border rounded-xl h-12 overflow-hidden focus-within:ring-2 focus-within:ring-primary/60 ${slugError ? "border-destructive" : "border-border"}`}>
            <span className="pl-3 text-sm text-muted-foreground whitespace-nowrap select-none">{getLinkDomain().replace(/^https?:\/\//, "")}/e/</span>
            <input
              id={EVENT_SLUG_FIELD_ID}
              ref={slugInputRef}
              value={slug}
              onChange={(e) => {
                const v = e.target.value.toLowerCase();
                setSlug(v);
                setSlugError(eventSlugError(v));
                if (error) setError("");
              }}
              placeholder="white-party"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={40}
              className="flex-1 min-w-0 h-full bg-transparent pr-3 text-sm font-medium outline-none placeholder:text-muted-foreground/50"
            />
          </div>
          {slugError
            ? <p className="text-xs text-destructive mt-1.5" role="alert">{slugError}</p>
            : <p className="text-xs text-muted-foreground mt-1.5">{EVENT_SLUG_HINT}. Share and promoter links use it when set.{original?.slug ? " Changing it breaks short links you already shared." : ""}</p>}
        </div>

        <div className="grid grid-cols-3 gap-3">
          <div>
            <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Date <span className="text-destructive">*</span></Label>
            <Input type="date" value={form.date} onChange={(e) => updateForm("date", e.target.value)} className="bg-secondary/50 border-border h-12 rounded-xl" />
          </div>
          <div>
            <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Start <span className="text-destructive">*</span></Label>
            <Input type="time" value={form.start_time} onChange={(e) => updateForm("start_time", e.target.value)} className="bg-secondary/50 border-border h-12 rounded-xl" />
          </div>
          <div>
            <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">End</Label>
            <Input type="time" value={form.end_time} onChange={(e) => updateForm("end_time", e.target.value)} className="bg-secondary/50 border-border h-12 rounded-xl" />
          </div>
        </div>
        <TimeZoneSelect value={form.timezone} onChange={(tz) => updateForm("timezone", tz)} />

        <div>
          <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Venue</Label>
          <Input placeholder="Venue name" value={form.venue_name} onChange={(e) => updateForm("venue_name", e.target.value)} className="bg-secondary/50 border-border h-12 rounded-xl mb-2" />
          <Input placeholder="Full address" value={form.address} onChange={(e) => updateForm("address", e.target.value)} className="bg-secondary/50 border-border h-12 rounded-xl" />
          {/* Free events only: paid events always show the venue to buyers. */}
          {!form.is_paid && (
            <div className="flex items-center justify-between gap-3 mt-3 bg-secondary/30 rounded-xl p-3 border border-border/50">
              <div className="flex items-center gap-3">
                <MapPinOff className="w-4 h-4 text-muted-foreground shrink-0" />
                <div>
                  <p className="text-sm font-medium">Hide location until approved</p>
                  <p className="text-xs text-muted-foreground">Guests only see the venue and address once you approve them onto the guestlist.</p>
                </div>
              </div>
              <Switch
                checked={form.hide_location_until_approved}
                onCheckedChange={(v) => updateForm("hide_location_until_approved", v)}
              />
            </div>
          )}
        </div>

        {/* Instagram */}
        <div>
          <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Instagram (Company)</Label>
          <div className="relative">
            <AtSign className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
            <Input
              placeholder="yourhandle"
              value={form.instagram}
              onChange={(e) => updateForm("instagram", e.target.value)}
              className="bg-secondary/50 border-border h-12 rounded-xl pl-9"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Dress Code</Label>
            <Input value={form.dress_code} onChange={(e) => updateForm("dress_code", e.target.value)} className="bg-secondary/50 border-border h-12 rounded-xl" />
          </div>
          <div>
            <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Capacity</Label>
            <Input type="number" value={form.capacity} onChange={(e) => updateForm("capacity", e.target.value)} className="bg-secondary/50 border-border h-12 rounded-xl" />
          </div>
        </div>

        <div>
          <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Description</Label>
          <Textarea value={form.description} onChange={(e) => updateForm("description", e.target.value)} rows={3} className="bg-secondary/50 border-border rounded-xl resize-none" />
        </div>

        <div>
          <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Entry Notes</Label>
          <Input value={form.entry_notes} onChange={(e) => updateForm("entry_notes", e.target.value)} className="bg-secondary/50 border-border h-12 rounded-xl" />
        </div>

        <div>
          <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Staff Notes (hidden from guests)</Label>
          <Input value={form.host_notes} onChange={(e) => updateForm("host_notes", e.target.value)} className="bg-secondary/50 border-border h-12 rounded-xl" />
        </div>

        <div className="space-y-4 bg-secondary/30 rounded-2xl p-4 border border-border/50">
          {form.is_paid ? (
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm font-medium">Public on Discover</p>
                <p className="text-xs text-muted-foreground">Visible on the discover page</p>
              </div>
              <Switch checked={form.is_public} onCheckedChange={(v) => updateForm("is_public", v)} />
            </div>
          ) : (
            <div>
              <p className="text-sm font-medium mb-2">How people join</p>
              <div className="space-y-2">
                <label className={`flex items-start gap-2 rounded-xl p-2.5 border cursor-pointer ${form.is_public ? "border-primary bg-primary/10" : "border-border bg-secondary/40"}`}>
                  <input type="radio" name="editevent-joinmode" checked={form.is_public} onChange={() => updateForm("is_public", true)} className="mt-0.5 accent-primary" />
                  <div>
                    <p className="text-sm font-medium">Public</p>
                    <p className="text-xs text-muted-foreground">Anyone can join instantly. Listed on Discover.</p>
                  </div>
                </label>
                <label className={`flex items-start gap-2 rounded-xl p-2.5 border cursor-pointer ${!form.is_public ? "border-primary bg-primary/10" : "border-border bg-secondary/40"}`}>
                  <input type="radio" name="editevent-joinmode" checked={!form.is_public} onChange={() => updateForm("is_public", false)} className="mt-0.5 accent-primary" />
                  <div>
                    <p className="text-sm font-medium">Private</p>
                    <p className="text-xs text-muted-foreground">Guests request to join — you approve each one.</p>
                  </div>
                </label>
              </div>
              {!form.is_public && (
                <div className="mt-3 pl-1">
                  <p className="text-xs text-muted-foreground mb-2">Who can find this event?</p>
                  <div className="space-y-2">
                    <label className={`flex items-start gap-2 rounded-xl p-2.5 border cursor-pointer ${form.discoverable ? "border-primary bg-primary/10" : "border-border bg-secondary/40"}`}>
                      <input type="radio" name="editevent-discovermode" checked={form.discoverable} onChange={() => updateForm("discoverable", true)} className="mt-0.5 accent-primary" />
                      <div>
                        <p className="text-sm font-medium">Show on Discover</p>
                        <p className="text-xs text-muted-foreground">Anyone can find it and request to join.</p>
                      </div>
                    </label>
                    <label className={`flex items-start gap-2 rounded-xl p-2.5 border cursor-pointer ${!form.discoverable ? "border-primary bg-primary/10" : "border-border bg-secondary/40"}`}>
                      <input type="radio" name="editevent-discovermode" checked={!form.discoverable} onChange={() => updateForm("discoverable", false)} className="mt-0.5 accent-primary" />
                      <div>
                        <p className="text-sm font-medium">Link only</p>
                        <p className="text-xs text-muted-foreground">Only people with the shared link can request to join.</p>
                      </div>
                    </label>
                  </div>
                </div>
              )}
              <div className="mt-4">
                <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Who's Going Visibility</Label>
                <div className="space-y-2">
                  {[
                    { v: "show_names", l: "Show names", d: "Guests see attendee names" },
                    { v: "count_only", l: "Show count only", d: "Just a number, no names" },
                    { v: "none", l: "Show nothing", d: "No attendee info at all" },
                  ].map((o) => (
                    <label key={o.v} className={`flex items-start gap-2 rounded-xl p-2.5 border cursor-pointer ${form.visibility === o.v ? "border-primary bg-primary/10" : "border-border bg-secondary/40"}`}>
                      <input type="radio" name="editevent-visibility" checked={form.visibility === o.v} onChange={() => updateForm("visibility", o.v)} className="mt-0.5 accent-primary" />
                      <div>
                        <p className="text-sm font-medium">{o.l}</p>
                        <p className="text-xs text-muted-foreground">{o.d}</p>
                      </div>
                    </label>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Plus-ones */}
        <div className="space-y-4 bg-secondary/30 rounded-2xl p-4 border border-border/50">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <UserPlus className="w-4 h-4 text-muted-foreground" />
              <div>
                <p className="text-sm font-medium">Allow +1s</p>
                <p className="text-xs text-muted-foreground">Approve a guest with a plus-one — they come as one guest on your list.</p>
              </div>
            </div>
            <Switch checked={form.plus_one_allowed} onCheckedChange={(v) => updateForm("plus_one_allowed", v)} />
          </div>
        </div>

        {/* Live passes */}
        <div className="space-y-4 bg-secondary/30 rounded-2xl p-4 border border-border/50">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <ScanLine className="w-4 h-4 text-muted-foreground" />
              <div>
                <p className="text-sm font-medium">Live passes</p>
                <p className="text-xs text-muted-foreground">Guest QR codes refresh every few seconds, so a screenshot can't be shared. Guests need signal to load their pass.</p>
                <p className="text-xs text-muted-foreground/80 mt-1">Can take up to 5 minutes for these changes to take effect.</p>
              </div>
            </div>
            <Switch checked={form.live_qr} onCheckedChange={(v) => updateForm("live_qr", v)} />
          </div>
        </div>

        {/* Paid Ticketing */}
        <div className="space-y-4 bg-secondary/30 rounded-2xl p-4 border border-border/50">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <Ticket className="w-4 h-4 text-muted-foreground" />
              <div>
                <p className="text-sm font-medium">Paid Event</p>
                <p className="text-xs text-muted-foreground">Sell tickets, or leave it free</p>
              </div>
            </div>
            <Switch checked={form.is_paid} onCheckedChange={(v) => updateForm("is_paid", v)} />
          </div>
          {form.is_paid && (
            <>
              <div>
                <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Currency</Label>
                <select value={form.currency} onChange={(e) => updateForm("currency", e.target.value)} className="w-full h-9 rounded-md border border-input bg-transparent px-3 text-sm">
                  {EVENT_CURRENCIES.map((c) => <option key={c.code} value={c.code}>{c.label}</option>)}
                </select>
              </div>
              <div>
                <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Booking Fee ({feeLabel(form.currency, fee)})</Label>
                <div className="space-y-2">
                  {[
                    { v: "pass_on", l: "Added at checkout", d: "Buyers see your set price while browsing; the booking fee is added at checkout. You receive full face value." },
                    { v: "absorb", l: "Absorbed in your payout", d: "Buyers pay exactly the price you set; the fee comes out of your share." },
                  ].map((o) => (
                    <label key={o.v} className={`flex items-start gap-2 rounded-xl p-2.5 border cursor-pointer ${form.fee_mode === o.v ? "border-primary bg-primary/10" : "border-border bg-secondary/40"}`}>
                      <input type="radio" name="fee_mode" checked={form.fee_mode === o.v} onChange={() => updateForm("fee_mode", o.v)} className="mt-0.5 accent-primary" />
                      <div>
                        <p className="text-sm font-medium">{o.l}</p>
                        <p className="text-xs text-muted-foreground">{o.d}</p>
                      </div>
                    </label>
                  ))}
                </div>
              </div>
              <div>
                <Label className="text-xs text-muted-foreground uppercase tracking-wider mb-1.5 block">Who's Going Visibility</Label>
                <div className="space-y-2">
                  {[
                    { v: "show_names", l: "Show names", d: "Guests see attendee names" },
                    { v: "count_only", l: "Show count only", d: "Just a number, no names" },
                    { v: "none", l: "Show nothing", d: "No attendee info at all" },
                  ].map((o) => (
                    <label key={o.v} className={`flex items-start gap-2 rounded-xl p-2.5 border cursor-pointer ${form.visibility === o.v ? "border-primary bg-primary/10" : "border-border bg-secondary/40"}`}>
                      <input type="radio" name="visibility" checked={form.visibility === o.v} onChange={() => updateForm("visibility", o.v)} className="mt-0.5 accent-primary" />
                      <div>
                        <p className="text-sm font-medium">{o.l}</p>
                        <p className="text-xs text-muted-foreground">{o.d}</p>
                      </div>
                    </label>
                  ))}
                </div>
              </div>
              <TicketingPanel eventId={id} paid={form.is_paid} currency={form.currency} stripeActive={stripeActive} feeMode={form.fee_mode} fee={fee} />
            </>
          )}
        </div>

        <Button
          className="w-full h-12 rounded-xl font-semibold bg-primary hover:bg-primary/90"
          onClick={handleSave}
          disabled={saving}
        >
          {saving ? "Saving..." : "Save Changes"}
        </Button>
      </div>
    </div>
  );
}