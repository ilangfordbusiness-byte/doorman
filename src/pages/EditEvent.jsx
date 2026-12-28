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
import { ArrowLeft, Ticket, AtSign, UserPlus, ScanLine, MapPinOff, Users, Link2, CalendarDays, Globe, Share2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import HomeButton from "@/components/HomeButton";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { useToast } from "@/components/ui/use-toast";
import LoadingSpinner from "../components/LoadingSpinner";
import TicketingPanel from "../components/TicketingPanel";
import EditSection, { FieldLabel, Segmented } from "../components/editEvent/EditSection";
import { useStripeStatus } from "@/hooks/useStripeStatus";
import { useBusinessStripeStatus } from "@/hooks/useBusinessStripeStatus";
import { getLinkDomain } from "@/lib/appUrl";
import { shareUrl } from "@/lib/native";
import { cleanName, eventShareUrl, eventSlugError, isNameTakenError, isNameFormatError, wantsEventSlugField, EVENT_SLUG_FIELD_ID, EVENT_SLUG_HINT, NAME_TAKEN } from "@/lib/shortLinks";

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
  // Which sections are open, and what was loaded (to tell when something
  // changed, for the save bar). Details and Tickets start open, being the
  // ones hosts edit most; a #short-link link also opens the Share section.
  const [open, setOpen] = useState(() => ({
    guests: false, door: false, share: wantsEventSlugField(location.hash), details: true, tickets: true,
  }));
  const [baseline, setBaseline] = useState(null);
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
      const loadedCoverId = evt.cover_image?.startsWith("__cover__") ? evt.cover_image.replace("__cover__", "") : "";
      const loadedCoverPreview = !loadedCoverId && evt.cover_image ? evt.cover_image : null;
      setCoverId(loadedCoverId);
      setCoverPreview(loadedCoverPreview);

      const loaded = {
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
      };
      setForm(loaded);
      setBaseline({ form: JSON.stringify(loaded), coverId: loadedCoverId, coverPreview: loadedCoverPreview });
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

  const savedSlug = original?.slug || "";
  const dirty = !!baseline && (
    JSON.stringify(form) !== baseline.form
    || coverId !== baseline.coverId
    || (coverPreview || null) !== baseline.coverPreview
    || slug !== savedSlug
  );
  const toggle = (key) => setOpen((o) => ({ ...o, [key]: !o[key] }));
  function jumpTo(key) {
    setOpen((o) => ({ ...o, [key]: true }));
    setTimeout(() => document.getElementById(`edit-${key}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 30);
  }
  function discard() {
    if (!baseline) return;
    setForm(JSON.parse(baseline.form));
    setCoverId(baseline.coverId);
    setCoverPreview(baseline.coverPreview);
    setSlug(savedSlug);
    setSlugError("");
    setError("");
  }

  const fieldCls = "bg-secondary/50 border-border h-11 rounded-xl";
  const visibilityText = { show_names: "names", count_only: "count only", none: "hidden" }[form.visibility] || "names";
  const reach = form.is_paid || form.is_public
    ? (form.is_public ? "On Discover" : "Not on Discover")
    : (form.discoverable ? "Private · on Discover" : "Private · link only");
  const whenText = [form.date && new Date(`${form.date}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" }),
    form.start_time && `${form.start_time.slice(0, 5)}${form.end_time ? `–${form.end_time.slice(0, 5)}` : ""}`,
    form.venue_name].filter(Boolean).join(" · ");
  const chips = [["guests", "Guests"], ["door", "Door"], ["share", "Link"], ["details", "Details"], ["tickets", "Tickets"]];

  return (
    <div className="max-w-lg mx-auto pb-32">
      {/* Header: what you're editing, and chips that jump to each section. */}
      <div className="sticky top-0 z-30 bg-background/85 backdrop-blur border-b border-border/40 pt-[env(safe-area-inset-top)]">
        <div className="flex items-center gap-3 px-4 pt-3 pb-2">
          <Button variant="ghost" size="icon" className="rounded-full shrink-0" onClick={returnToEvent} aria-label="Back to event">
            <ArrowLeft className="w-5 h-5" />
          </Button>
          <div className="flex-1 min-w-0">
            <p className="text-[11px] text-muted-foreground">Edit event</p>
            <h1 className="font-heading font-semibold truncate">{form.title || "Untitled event"}</h1>
          </div>
          <HomeButton />
        </div>
        <div className="flex gap-1.5 px-4 pb-2.5 overflow-x-auto no-scrollbar">
          {chips.map(([key, label]) => (
            <button key={key} type="button" onClick={() => jumpTo(key)}
              className={`px-3 py-1.5 rounded-full text-xs border whitespace-nowrap transition-colors ${open[key] ? "border-primary/60 text-foreground bg-primary/10" : "border-border bg-secondary/50 text-muted-foreground"}`}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="px-4 pt-4 space-y-3">
        {error && (
          <div className="bg-destructive/10 border border-destructive/30 rounded-xl px-4 py-3">
            <p className="text-sm text-destructive font-medium">{error}</p>
          </div>
        )}

        {/* Guests & privacy */}
        <EditSection id="edit-guests" icon={Users} title="Guests & privacy" open={open.guests} onToggle={() => toggle("guests")}
          summary={`${reach} · Who's going: ${visibilityText}`}>
          {form.is_paid ? (
            <SwitchRow icon={Globe} title="Show on Discover" desc="Anyone can find this event and buy tickets"
              checked={form.is_public} onChange={(v) => updateForm("is_public", v)} />
          ) : (
            <div className="space-y-3">
              <div>
                <FieldLabel>How people join</FieldLabel>
                <Segmented name="How people join" value={form.is_public ? "public" : "private"}
                  onChange={(v) => updateForm("is_public", v === "public")}
                  options={[{ v: "public", l: "Anyone, instantly" }, { v: "private", l: "I approve each one" }]} />
              </div>
              {!form.is_public && (
                <div>
                  <FieldLabel>Who can find it</FieldLabel>
                  <Segmented name="Who can find it" value={form.discoverable ? "discover" : "link"}
                    onChange={(v) => updateForm("discoverable", v === "discover")}
                    options={[{ v: "discover", l: "On Discover" }, { v: "link", l: "Link only" }]} />
                </div>
              )}
              <p className="text-[11px] text-muted-foreground">
                {form.is_public ? "Anyone can join instantly, and it's listed on Discover."
                  : form.discoverable ? "Anyone can find it and request to join." : "Only people with the link can request to join."}
              </p>
            </div>
          )}
          <div>
            <FieldLabel>Who&apos;s going</FieldLabel>
            <Segmented name="Who's going" value={form.visibility} onChange={(v) => updateForm("visibility", v)}
              options={[{ v: "show_names", l: "Names" }, { v: "count_only", l: "Count" }, { v: "none", l: "Hidden" }]} />
            <p className="text-[11px] text-muted-foreground mt-1.5">
              {form.visibility === "show_names" ? "Guests see who's going. People without a ticket see the count and a few people they know."
                : form.visibility === "count_only" ? "Guests see how many are going, but no names." : "Nobody sees who's going."}
            </p>
          </div>
          <SwitchRow icon={UserPlus} title="Allow +1s" desc="Approve a guest with a plus-one; they come as one guest on your list."
            checked={form.plus_one_allowed} onChange={(v) => updateForm("plus_one_allowed", v)} />
          {/* Free events only: paid events always show the venue to buyers. */}
          {!form.is_paid && (
            <SwitchRow icon={MapPinOff} title="Hide location until approved" desc="Guests see the venue and address once you approve them."
              checked={form.hide_location_until_approved} onChange={(v) => updateForm("hide_location_until_approved", v)} />
          )}
        </EditSection>

        {/* Door */}
        <EditSection id="edit-door" icon={ScanLine} title="Door" open={open.door} onToggle={() => toggle("door")}
          summary={[form.capacity ? `Capacity ${form.capacity}` : "No capacity set", form.live_qr ? "Live passes on" : "Standard passes"].join(" · ")}>
          <div>
            <FieldLabel htmlFor="edit-capacity">Capacity</FieldLabel>
            <Input id="edit-capacity" type="number" inputMode="numeric" placeholder="No limit" value={form.capacity}
              onChange={(e) => updateForm("capacity", e.target.value)} className={fieldCls} />
          </div>
          <SwitchRow icon={ScanLine} title="Live passes"
            desc="Guest QR codes refresh every few seconds, so a screenshot can't be shared. Guests need signal to load their pass. Changes can take up to 5 minutes."
            checked={form.live_qr} onChange={(v) => updateForm("live_qr", v)} />
          <div>
            <FieldLabel htmlFor="edit-staff-notes">Notes for door staff (guests never see these)</FieldLabel>
            <Input id="edit-staff-notes" placeholder="e.g. VIP table on the left" value={form.host_notes}
              onChange={(e) => updateForm("host_notes", e.target.value)} className={fieldCls} />
          </div>
        </EditSection>

        {/* Share link */}
        <EditSection id="edit-share" icon={Link2} title="Share link" open={open.share} onToggle={() => toggle("share")}
          summary={slug ? `${getLinkDomain().replace(/^https?:\/\//, "")}/e/${slug}` : "No short link yet"}>
          <div>
            <FieldLabel htmlFor={EVENT_SLUG_FIELD_ID}>Short link (optional)</FieldLabel>
            <div className={`flex items-center bg-secondary/50 border rounded-xl h-11 overflow-hidden focus-within:ring-2 focus-within:ring-primary/60 ${slugError ? "border-destructive" : "border-border"}`}>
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
              : <p className="text-[11px] text-muted-foreground mt-1.5">{EVENT_SLUG_HINT}. Share and promoter links use it when set.{original?.slug ? " Changing it breaks short links you already shared." : ""}</p>}
          </div>
          {/* The saved link, ready to send (an unsaved name isn't a working link yet). */}
          <Button variant="outline" className="w-full h-10 rounded-xl gap-2" disabled={slug !== savedSlug}
            onClick={async () => {
              const url = eventShareUrl(getLinkDomain(), original);
              const r = await shareUrl({ title: form.title, url });
              if (r === "copied") toast({ title: "Link copied" });
            }}>
            <Share2 className="w-4 h-4" /> {slug !== savedSlug ? "Save to share the new link" : "Share event link"}
          </Button>
        </EditSection>

        {/* Details */}
        <EditSection id="edit-details" icon={CalendarDays} title="Details" open={open.details} onToggle={() => toggle("details")}
          summary={whenText || "Name, date, venue"}>
          <CoverPicker
            value={coverId}
            onChange={(cid) => { setCoverId(cid); setCoverPreview(null); }}
            title={form.title}
          />
          <CoverPhotoUpload value={coverPreview} onChange={handleCoverPhoto} />
          <div>
            <FieldLabel htmlFor="edit-title">Event name *</FieldLabel>
            <Input id="edit-title" value={form.title} onChange={(e) => updateForm("title", e.target.value)} className={`${fieldCls} font-medium`} />
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div>
              <FieldLabel htmlFor="edit-date">Date *</FieldLabel>
              <Input id="edit-date" type="date" value={form.date} onChange={(e) => updateForm("date", e.target.value)} className={fieldCls} />
            </div>
            <div>
              <FieldLabel htmlFor="edit-start">Starts *</FieldLabel>
              <Input id="edit-start" type="time" value={form.start_time} onChange={(e) => updateForm("start_time", e.target.value)} className={fieldCls} />
            </div>
            <div>
              <FieldLabel htmlFor="edit-end">Ends</FieldLabel>
              <Input id="edit-end" type="time" value={form.end_time} onChange={(e) => updateForm("end_time", e.target.value)} className={fieldCls} />
            </div>
          </div>
          <TimeZoneSelect value={form.timezone} onChange={(tz) => updateForm("timezone", tz)} />
          <div className="space-y-2">
            <FieldLabel htmlFor="edit-venue">Venue</FieldLabel>
            <Input id="edit-venue" placeholder="Venue name" value={form.venue_name} onChange={(e) => updateForm("venue_name", e.target.value)} className={fieldCls} />
            <Input placeholder="Full address" aria-label="Full address" value={form.address} onChange={(e) => updateForm("address", e.target.value)} className={fieldCls} />
          </div>
          <div>
            <FieldLabel htmlFor="edit-about">About</FieldLabel>
            <Textarea id="edit-about" value={form.description} onChange={(e) => updateForm("description", e.target.value)} rows={4}
              className="bg-secondary/50 border-border rounded-xl resize-none" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <FieldLabel htmlFor="edit-dress">Dress code</FieldLabel>
              <Input id="edit-dress" value={form.dress_code} onChange={(e) => updateForm("dress_code", e.target.value)} className={fieldCls} />
            </div>
            <div>
              <FieldLabel htmlFor="edit-instagram">Instagram</FieldLabel>
              <div className="relative">
                <AtSign className="w-4 h-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
                <Input id="edit-instagram" placeholder="yourhandle" value={form.instagram}
                  onChange={(e) => updateForm("instagram", e.target.value)} className={`${fieldCls} pl-9`} />
              </div>
            </div>
          </div>
          <div>
            <FieldLabel htmlFor="edit-entry">Entry info for guests</FieldLabel>
            <Input id="edit-entry" placeholder="e.g. 18+ · photo ID · last entry 12:30am" value={form.entry_notes}
              onChange={(e) => updateForm("entry_notes", e.target.value)} className={fieldCls} />
          </div>
        </EditSection>

        {/* Tickets */}
        <EditSection id="edit-tickets" icon={Ticket} title="Tickets" open={open.tickets} onToggle={() => toggle("tickets")}
          summary={form.is_paid ? `Paid · ${String(form.currency).toUpperCase()} · ${form.fee_mode === "absorb" ? "you pay the booking fee" : "buyers pay the booking fee"}` : "Free event"}>
          <SwitchRow icon={Ticket} title="Sell tickets" desc={form.is_paid ? "Guests buy a ticket to get in" : "Free: guests join the guestlist"}
            checked={form.is_paid} onChange={(v) => updateForm("is_paid", v)} />
          {form.is_paid && (
            <>
              <div className="grid grid-cols-[110px_1fr] gap-2 items-end">
                <div>
                  <FieldLabel htmlFor="edit-currency">Currency</FieldLabel>
                  <select id="edit-currency" value={form.currency} onChange={(e) => updateForm("currency", e.target.value)}
                    className="w-full h-11 rounded-xl border border-border bg-secondary/50 px-3 text-sm">
                    {EVENT_CURRENCIES.map((c) => <option key={c.code} value={c.code}>{c.label}</option>)}
                  </select>
                </div>
                <div>
                  <FieldLabel>Booking fee ({feeLabel(form.currency, fee)})</FieldLabel>
                  <Segmented name="Booking fee" value={form.fee_mode} onChange={(v) => updateForm("fee_mode", v)}
                    options={[{ v: "absorb", l: "I pay it" }, { v: "pass_on", l: "Buyer pays it" }]} />
                </div>
              </div>
              <p className="text-[11px] text-muted-foreground -mt-2">
                {form.fee_mode === "absorb" ? "Buyers pay exactly the price you set; the fee comes out of your share."
                  : "Buyers see your price while browsing; the fee is added at checkout. You get full face value."}
              </p>
              {dirty && (form.currency !== JSON.parse(baseline.form).currency || form.fee_mode !== JSON.parse(baseline.form).fee_mode) && (
                <p className="text-[11px] text-amber-300">Save to use the new currency or fee setting for tiers.</p>
              )}
              <TicketingPanel eventId={id} paid={form.is_paid} currency={form.currency} stripeActive={stripeActive} feeMode={form.fee_mode} fee={fee} />
            </>
          )}
        </EditSection>
      </div>

      {/* Save bar: shown only when something on the page has changed. Tiers
          and promo codes save on their own. */}
      <div className={`fixed bottom-0 inset-x-0 left-[var(--side-nav,0px)] z-40 transition-transform duration-200 ${dirty || saving ? "translate-y-0" : "translate-y-[140%]"}`}>
        <div className="max-w-lg mx-auto px-4 pb-[calc(16px+env(safe-area-inset-bottom))]">
          <div className="flex items-center gap-2 rounded-2xl border border-border bg-card/95 backdrop-blur p-2 pl-4 shadow-2xl">
            <p className="flex-1 text-sm flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-amber-300 shrink-0" /> Unsaved changes
            </p>
            <Button variant="ghost" className="h-10 rounded-xl text-muted-foreground" onClick={discard} disabled={saving}>Discard</Button>
            <Button className="h-10 px-5 rounded-xl font-semibold" onClick={handleSave} disabled={saving}>
              {saving ? "Saving..." : "Save"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

// A setting with an on/off switch: icon, title, one line of help.
function SwitchRow({ icon: Icon, title, desc, checked, onChange }) {
  return (
    <div className="flex items-center gap-3">
      {Icon && <Icon className="w-4 h-4 text-muted-foreground shrink-0" />}
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium">{title}</p>
        <p className="text-xs text-muted-foreground">{desc}</p>
      </div>
      <Switch checked={checked} onCheckedChange={onChange} aria-label={title} />
    </div>
  );
}
