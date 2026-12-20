import { timeSuffix } from "@/lib/eventTime";
import { lazy, Suspense, useState, useEffect, useRef, useCallback } from "react";
import { useParams, useNavigate, useLocation } from "react-router-dom";
import { api } from "@/api/data";
import { isOwnEntry } from "@/lib/ownEntry";
import { useAuth } from "@/lib/AuthContext";
import { firstMissing } from "@/lib/profileSetup";
import { canFetch, liveTick, prepareBatch } from "@/lib/liveQr";
import { QRCodeSVG } from "qrcode.react";
import { ArrowLeft, Shield, Send, ChevronLeft, ChevronRight, Clock as ClockIcon, ScanLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import StatusBadge from "../components/StatusBadge";
import LoadingSpinner from "../components/LoadingSpinner";
import TransferTicketDialog from "../components/TransferTicketDialog";
import { useToast } from "@/components/ui/use-toast";
import { useTilt } from "@/hooks/useTilt";
import { usePassBrightness } from "@/hooks/usePassBrightness";
import { addPassToAppleWallet, canAddToAppleWallet, openAppleWalletPassLink, walletUsesPassBytes } from "@/lib/native";
import AddToAppleWalletButton from "../components/AddToAppleWalletButton";
import moment from "moment";

const ProfileSetupFlow = lazy(() => import("@/components/ProfileSetupFlow"));

// On by default now that walletPass has its Apple signing secrets in
// production. Set VITE_APPLE_WALLET_ENABLED=false to hide the button.
const WALLET_ENABLED = import.meta.env.VITE_APPLE_WALLET_ENABLED !== "false";

export default function GuestPass() {
  const { id } = useParams();
  const navigate = useNavigate();
  const routerLocation = useLocation();
  const [event, setEvent] = useState(null);
  const [entries, setEntries] = useState([]);
  const [entryIndex, setEntryIndex] = useState(0);
  const [entry, setEntry] = useState(null);
  const [qrData, setQrData] = useState("");
  const [loading, setLoading] = useState(true);
  const { checkAppState } = /** @type {any} */ (useAuth());
  const [detailsFor, setDetailsFor] = useState(null); // the profile that still needs a phone or Instagram
  const [locationTracking, setLocationTracking] = useState(false);
  const [autoCheckedOut, setAutoCheckedOut] = useState(false);
  const [showTransfer, setShowTransfer] = useState(false);
  const [pendingTransfer, setPendingTransfer] = useState(null);
  const { toast } = useToast();
  const intervalRef = useRef(null);
  const watchIdRef = useRef(null);
  const liveBatchRef = useRef(null);
  const liveFetchingRef = useRef(false);
  // Failed liveQrBatch attempts in a row, and when the last one started: the
  // delay before the next attempt grows from 1 s to 15 s (canFetch).
  const liveRetryRef = useRef({ failures: 0, lastAttempt: 0 });
  const [liveError, setLiveError] = useState(false); // live-pass batch failed to load
  const [walletBusy, setWalletBusy] = useState(false);
  const walletRef = useRef(null);
  // Feature-detected once: old app builds have no Wallet plugin.
  const [walletAvailable] = useState(() => WALLET_ENABLED && canAddToAppleWallet());
  // Ticket emails link here with ?wallet=1 to point Apple users at the button.
  const walletHinted = new URLSearchParams(window.location.search).get("wallet") === "1";
  useEffect(() => {
    if (walletHinted && qrData) walletRef.current?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  }, [walletHinted, qrData]);
  const tiltRef = useTilt({ max: 14 });
  // Full brightness while a scannable code is on screen (iOS app only).
  usePassBrightness(!!qrData && !!entry && ["approved", "invited"].includes(entry.status));
  // Track the active entry + last-seen live_qr mode so the pass can switch
  // itself when the host toggles live passes mid-event (see the poll below).
  const entryRef = useRef(null);
  const liveModeRef = useRef(null);

  useEffect(() => {
    loadPass();
    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [id]);

  // If the host turns live passes on/off while the pass is open, switch the
  // displayed code without the guest having to reopen it. Hosts set this
  // before the event, so the check is slow on purpose: every 5 minutes while
  // the pass is on screen, and when the guest comes back to it (at most once
  // per 30s). With a full queue holding passes open, a faster poll is most of
  // the door's database load. Only regenerates when the mode actually changes.
  useEffect(() => {
    let lastCheck = Date.now();
    const check = async () => {
      if (document.hidden) return;
      lastCheck = Date.now();
      try {
        const events = await api.entities.Event.filter({ id });
        const next = events[0];
        if (!next) return;
        const nextLive = !!next.live_qr;
        if (liveModeRef.current !== null && nextLive !== liveModeRef.current) {
          liveModeRef.current = nextLive;
          setEvent(next);
          const active = entryRef.current;
          if (active && ["approved", "invited"].includes(active.status)) {
            generateQR(active, next);
          }
        }
      } catch {
        // offline / transient — try again next tick
      }
    };
    const onVisible = () => {
      if (!document.hidden && Date.now() - lastCheck > 30_000) check();
    };
    const poll = setInterval(check, 5 * 60_000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [id]);

  async function loadPass() {
    try {
      const authed = await api.auth.isAuthenticated();
      if (!authed) {
        api.auth.redirectToLogin(window.location.href);
        return;
      }
      const me = await api.auth.me();
      const events = await api.entities.Event.filter({ id });
      if (!events.length) return navigate("/");
      setEvent(events[0]);
      liveModeRef.current = !!events[0].live_qr;

      // Own entries, matched like the Guest tab: by account or by email
      // (ignoring case). Managers/admins can read the whole list, so filter here.
      const allEntries = (await api.entities.GuestlistEntry.filter({ event_id: id }))
        .filter((e) => isOwnEntry(e, me));
      if (!allEntries.length) return navigate(`/event/${id}`);

      // Order: usable tickets (approved/invited) first, then the rest.
      const rank = (s) => (["approved", "invited"].includes(s) ? 0 : s === "checked_in" ? 1 : 2);
      allEntries.sort((a, b) => rank(a.status) - rank(b.status));

      // A place asked for on the guestlist comes with the guest's details: the
      // ones the normal sign-up needs come before the pass. This page is outside
      // Layout, so its gate doesn't run here. Never for a ticket someone bought.
      const top = allEntries[0];
      if (top.source === "request" && !top.order_id && ["approved", "invited"].includes(top.status) && firstMissing(me, false)) {
        setDetailsFor(me);
        return;
      }

      setEntries(allEntries);
      setEntryIndex(0);
      setEntry(allEntries[0]);
      entryRef.current = allEntries[0];

      if (["approved", "invited"].includes(allEntries[0].status)) {
        generateQR(allEntries[0], events[0]);
      }

      loadPendingTransfer(allEntries[0].id);

      // Start location watch if already checked in
      if (allEntries[0].status === "checked_in" && !allEntries[0].checked_out_at) {
        startLocationWatch(allEntries[0], events[0]);
      }
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  }

  async function loadPendingTransfer(entryId) {
    try {
      const t = await api.entities.TicketTransfer.filter({ guestlist_entry_id: entryId, status: "pending" });
      setPendingTransfer(t[0] || null);
    } catch {
      setPendingTransfer(null);
    }
  }

  function selectEntry(idx) {
    const e = entries[idx];
    if (!e) return;
    setEntryIndex(idx);
    setEntry(e);
    entryRef.current = e;
    setQrData("");
    if (["approved", "invited"].includes(e.status)) generateQR(e, event);
    loadPendingTransfer(e.id);
    stopLocationWatch();
    if (e.status === "checked_in" && !e.checked_out_at) {
      startLocationWatch(e, event);
    }
  }

  useEffect(() => {
    return () => stopLocationWatch();
  }, []);

  async function handleCheckOut(auto = false) {
    const now = new Date().toISOString();
    await api.entities.GuestlistEntry.update(entry.id, { checked_out_at: now });
    setEntry((prev) => ({ ...prev, checked_out_at: now }));
    if (auto) setAutoCheckedOut(true);
    stopLocationWatch();
  }

  function stopLocationWatch() {
    if (watchIdRef.current !== null) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
    }
    setLocationTracking(false);
  }

  const startLocationWatch = useCallback((currentEntry, currentEvent) => {
    if (!currentEvent.venue_lat || !currentEvent.venue_lng) return;
    if (!navigator.geolocation) return;
    if (currentEntry.checked_out_at) return;

    setLocationTracking(true);
    watchIdRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords;
        const dist = getDistanceMeters(latitude, longitude, currentEvent.venue_lat, currentEvent.venue_lng);
        // Auto-checkout if more than 300m from venue
        if (dist > 300) {
          handleCheckOut(true);
        }
      },
      () => setLocationTracking(false),
      { enableHighAccuracy: true, timeout: 30000, maximumAge: 30000 }
    );
  }, []);

  function getDistanceMeters(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const dLat = ((lat2 - lat1) * Math.PI) / 180;
    const dLng = ((lng2 - lng1) * Math.PI) / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function stopLiveQr() {
    if (intervalRef.current) { clearInterval(intervalRef.current); intervalRef.current = null; }
    liveBatchRef.current = null;
    liveFetchingRef.current = false;
    liveRetryRef.current = { failures: 0, lastAttempt: 0 };
  }

  async function generateQR(entry, evt) {
    stopLiveQr();
    if (evt?.live_qr) {
      startLiveQr(entry);
      return;
    }
    // Static single-use pass: the QR secret never reaches the browser; the
    // payload is minted server-side for the ticket's owner.
    try {
      const res = await api.functions.invoke("myQrPayload", { entry_id: entry.id });
      setQrData(res.data || "");
    } catch (e) {
      console.error("Failed to generate QR payload:", e);
      setQrData("");
    }
  }

  // Live (rotating) pass: fetch a batch of time-windowed signatures once, then
  // render the current window's code locally and rotate it every second. The
  // code itself only changes each period (~10s), so a screenshot goes stale
  // quickly; the batch lets it keep rotating through a brief signal drop.
  function startLiveQr(entry) {
    setQrData("");
    setLiveError(false);
    fetchLiveBatch(entry.id, true);
    intervalRef.current = setInterval(() => renderLiveToken(entry.id), 1000);
  }

  // `force` skips the retry delay (first load, and the "Try again" button).
  async function fetchLiveBatch(entryId, force = false) {
    if (liveFetchingRef.current) return;
    const retry = liveRetryRef.current;
    if (!force && !canFetch(Date.now(), retry.lastAttempt, retry.failures)) return;
    liveFetchingRef.current = true;
    retry.lastAttempt = Date.now();
    try {
      const sentAt = Date.now();
      const res = await api.functions.invoke("liveQrBatch", { entry_id: entryId });
      // The entry or the mode changed while the request was open: drop it.
      if (entryRef.current?.id !== entryId || !liveModeRef.current) return;
      const batch = prepareBatch(res?.data, entryId, sentAt, Date.now());
      if (batch) {
        liveBatchRef.current = batch;
        setLiveError(false);
        // A batch that has no code for the current time (only possible with
        // an old server and a wrong phone clock) counts as a failed attempt,
        // so the next fetch waits.
        retry.failures = liveTick(batch, Date.now()).outOfRange ? retry.failures + 1 : 0;
        renderLiveToken(entryId);
      } else {
        retry.failures += 1;
        setLiveError(true);
      }
    } catch (e) {
      console.error("Failed to load live pass:", e);
      retry.failures += 1;
      setLiveError(true);
    } finally {
      liveFetchingRef.current = false;
    }
  }

  function retryLiveQr() {
    if (!entry) return;
    setLiveError(false);
    liveBatchRef.current = null;
    fetchLiveBatch(entry.id, true);
  }

  // The window comes from the server clock (the batch holds the offset), so a
  // wrong phone clock does not change the code. See src/lib/liveQr.js.
  function renderLiveToken(entryId) {
    const b = liveBatchRef.current;
    if (!b || b.entryId !== entryId) {
      // No batch yet (the first fetch failed): try again, with the retry delay.
      if (!b && entryRef.current?.id === entryId) fetchLiveBatch(entryId);
      return;
    }
    const tick = liveTick(b, Date.now());
    // With no code for this time, the last code stays until a batch arrives.
    if (tick.code) setQrData(tick.code);
    // Refetch a little before the batch runs out so rotation never stalls.
    if (tick.refetch) fetchLiveBatch(entryId);
  }

  async function addToWallet() {
    if (!entry || walletBusy) return;
    setWalletBusy(true);
    try {
      if (walletUsesPassBytes()) {
        // App: the native plugin presents the add-pass sheet from the bytes.
        const blob = await api.wallet.pass(entry.id);
        await addPassToAppleWallet(blob);
      } else {
        // Web: Safari adds a pass only from a real HTTPS navigation.
        openAppleWalletPassLink(await api.wallet.passLink(entry.id));
      }
    } catch (e) {
      toast({
        title: "Couldn't add to Apple Wallet",
        description: e?.message || "Try again in a moment.",
        variant: "destructive",
      });
    } finally {
      setWalletBusy(false);
    }
  }

  async function cancelPendingTransfer() {
    if (!pendingTransfer) return;
    try {
      await api.entities.TicketTransfer.update(pendingTransfer.id, {
        status: "cancelled",
        cancelled_at: new Date().toISOString(),
      });
      setPendingTransfer(null);
    } catch {}
  }

  if (loading) return <LoadingSpinner fullScreen />;

  if (detailsFor) {
    const done = async () => {
      await checkAppState();
      setLoading(true);
      setDetailsFor(null);
      loadPass();
    };
    return (
      <Suspense fallback={<LoadingSpinner fullScreen />}>
        <ProfileSetupFlow me={detailsFor} photo={false} note="Final steps to get your ticket" onDone={done} />
      </Suspense>
    );
  }

  if (!event || !entry) return (
    <div className="max-w-lg mx-auto px-4 pt-10 text-center">
      <p className="text-sm text-muted-foreground">Couldn't load this ticket.</p>
      <Button className="mt-4" onClick={() => navigate("/guest")}>My tickets</Button>
    </div>
  );

  const eventDate = moment(event.date);
  const isApproved = ["approved", "invited"].includes(entry.status);
  const isCheckedIn = entry.status === "checked_in";
  const isDenied = entry.status === "denied" || entry.status === "revoked";
  const hasMultiple = entries.length > 1;
  // Back always lands on this event's page. Opened from that page: step back
  // to it (keeps its scroll). From anywhere else (Home, checkout, a link):
  // swap the pass for the event page, so the next back goes where they came from.
  const goBack = () => (routerLocation.state?.fromEvent === id
    ? navigate(-1)
    : navigate(`/event/${id}`, { replace: true }));
  const ticketLabel = entry.notes || entry.guest_name || "Ticket";

  return (
    <div className="min-h-screen bg-background flex flex-col">
      {/* Header */}
      <div className="px-4 pt-4 pb-2 flex items-center gap-3">
        <Button variant="ghost" size="icon" className="rounded-full" onClick={goBack} aria-label="Back to event">
          <ArrowLeft className="w-5 h-5" />
        </Button>
        <h1 className="font-heading font-bold text-lg">Your Pass</h1>
      </div>

      <div className="flex-1 flex flex-col items-center justify-center px-4 pb-8">
        {/* Pass Card — holographic, tilts toward the pointer/finger */}
        <div ref={tiltRef} className="w-full max-w-sm [transform-style:preserve-3d]" style={{ touchAction: "pan-y" }}>
        {/* Animated neon gradient border + outer glow */}
        <div className="relative rounded-[28px] p-[2px] overflow-hidden shadow-[0_0_45px_-8px_hsl(270_90%_65%/0.55)]">
          <div
            className="absolute inset-[-60%] animate-[spin_8s_linear_infinite] motion-reduce:hidden"
            style={{ background: "conic-gradient(from 0deg, hsl(270 90% 65%), hsl(180 100% 50%), hsl(320 90% 60%), hsl(270 90% 65%))" }}
          />
          <div
            className="absolute inset-0 hidden rounded-[28px] motion-reduce:block"
            style={{ background: "linear-gradient(135deg, hsl(270 90% 65%), hsl(180 100% 50%))" }}
          />
          <div className="relative bg-card rounded-[26px] overflow-hidden">
          {/* Top section */}
          <div className="bg-gradient-to-br from-primary/20 via-primary/5 to-transparent p-6 text-center border-b border-border/50">
            {hasMultiple && (
              <div className="flex items-center justify-center gap-3 mb-2">
                <button onClick={() => selectEntry(Math.max(0, entryIndex - 1))} disabled={entryIndex === 0} className="text-muted-foreground disabled:opacity-30 hover:text-foreground">
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <span className="text-[11px] text-muted-foreground uppercase tracking-wider">Ticket {entryIndex + 1} of {entries.length}</span>
                <button onClick={() => selectEntry(Math.min(entries.length - 1, entryIndex + 1))} disabled={entryIndex === entries.length - 1} className="text-muted-foreground disabled:opacity-30 hover:text-foreground">
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            )}
            <h2 className="font-heading font-bold text-xl text-foreground">{event.title}</h2>
            <p className="text-sm text-muted-foreground mt-1">{event.host_name}</p>
            {/* Ticket type, with the host's description: often the entrance
                time ("Entrance 11:45-12:30"), which the door needs to see. */}
            {entry.tier_name && (
              <div className="mt-3 inline-flex flex-col items-center rounded-2xl bg-background/60 border border-border/60 px-4 py-2 max-w-full">
                <span className="text-[11px] uppercase tracking-wider text-muted-foreground">{entry.tier_name}</span>
                {entry.tier_description && (
                  <span className="text-sm font-semibold text-foreground mt-0.5 break-words" data-testid="pass-ticket-info">{entry.tier_description}</span>
                )}
              </div>
            )}
          </div>

          {/* QR Section */}
          <div className="px-3 py-6 flex flex-col items-center">
            {isApproved && qrData && (
              <>
                {/* As large as the card permits, up to 288px: a door camera
                    reads large modules from further away and with less focus.
                    The white border is the QR quiet zone (marginSize, 4
                    modules), so it grows and shrinks with the code. Sizes are
                    in px, not rem: the root font size must not change them. */}
                <div className="relative z-30 w-full max-w-[288px]">
                  <div className="aspect-square bg-white rounded-2xl overflow-hidden">
                    {/* Rendered locally: the signed payload never leaves the
                        device and the pass still works with no signal at the door. */}
                    <QRCodeSVG value={qrData} size={288} level="M" marginSize={4} bgColor="#FFFFFF" fgColor="#000000"
                      className="block w-full h-full" role="img" aria-label="QR Code" key={qrData} />
                  </div>
                </div>
                <div className="flex items-center gap-1.5 mt-5 text-xs text-muted-foreground">
                  <Shield className="w-3.5 h-3.5" />
                  <span>{event.live_qr ? "Live code · refreshes every few seconds" : "Single-use code · Valid until first scan"}</span>
                </div>
                {/* Wallet holds a static code, so live-pass events get no button
                    (walletPass refuses them too). */}
                {walletAvailable && !event.live_qr && (
                  <div ref={walletRef} className={`relative z-30 mt-4 rounded-[12px] ${walletHinted ? "ring-2 ring-primary/70 ring-offset-2 ring-offset-card" : ""}`}>
                    <AddToAppleWalletButton onClick={addToWallet} busy={walletBusy} />
                  </div>
                )}
              </>
            )}

            {/* Live pass still loading (or offline): the code can't rotate without
                one connection first, so nudge the guest to get signal. */}
            {isApproved && !qrData && event.live_qr && !liveError && (
              <div className="py-10 text-center">
                <div className="w-16 h-16 rounded-full bg-primary/15 flex items-center justify-center mx-auto mb-4">
                  <ScanLine className="w-7 h-7 text-primary animate-pulse" />
                </div>
                <p className="font-heading font-semibold text-base text-foreground">Loading your live pass…</p>
                <p className="text-sm text-muted-foreground mt-1">This event uses live codes — connect to the internet to load it.</p>
              </div>
            )}

            {isApproved && !qrData && event.live_qr && liveError && (
              <div className="py-10 text-center">
                <div className="w-16 h-16 rounded-full bg-destructive/15 flex items-center justify-center mx-auto mb-4">
                  <ScanLine className="w-7 h-7 text-destructive" />
                </div>
                <p className="font-heading font-semibold text-base text-foreground">Couldn't load your live pass</p>
                <p className="text-sm text-muted-foreground mt-1 mb-4">Check your connection and try again. If it keeps failing, show this screen at the door — staff can check you in by name.</p>
                <button
                  onClick={retryLiveQr}
                  className="inline-flex items-center justify-center h-10 px-5 rounded-xl bg-primary text-primary-foreground font-semibold text-sm hover:bg-primary/90"
                >
                  Try again
                </button>
              </div>
            )}

            {isCheckedIn && (
            <div className="py-8 text-center">
            <div className="w-20 h-20 rounded-full bg-emerald-500/20 flex items-center justify-center mx-auto mb-4">
            <span className="text-4xl">✓</span>
            </div>
            <p className="font-heading font-bold text-lg text-emerald-400">Checked In</p>
            <p className="text-sm text-muted-foreground mt-1">You're inside! Enjoy the event.</p>
            {autoCheckedOut ? (
              <p className="text-xs text-emerald-600 mt-3">Auto checked out when you left 👋</p>
            ) : !entry.checked_out_at ? (
              <>
                {locationTracking && (
                  <div className="flex items-center justify-center gap-1.5 mt-3">
                    <div className="w-1.5 h-1.5 bg-emerald-400 rounded-full animate-pulse" />
                    <span className="text-[10px] text-muted-foreground">Auto-checkout active</span>
                  </div>
                )}
                {!locationTracking && event?.venue_lat && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-3 rounded-full text-xs text-muted-foreground"
                    onClick={() => startLocationWatch(entry, event)}
                  >
                    📍 Enable auto-checkout
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-3 rounded-full border-border text-muted-foreground"
                  onClick={() => handleCheckOut(false)}
                >
                  Leaving? Check Out
                </Button>
              </>
            ) : (
              <p className="text-xs text-muted-foreground mt-3">Checked out ✓</p>
            )}
            </div>
            )}

            {isDenied && (
              <div className="py-8 text-center">
                <div className="w-20 h-20 rounded-full bg-destructive/20 flex items-center justify-center mx-auto mb-4">
                  <span className="text-4xl">✗</span>
                </div>
                <p className="font-heading font-bold text-lg text-destructive">Not Approved</p>
                <p className="text-sm text-muted-foreground mt-1">Your request was not approved.</p>
              </div>
            )}

            {entry.status === "waitlist" && (
              <div className="py-8 text-center">
                <div className="w-20 h-20 rounded-full bg-purple-500/20 flex items-center justify-center mx-auto mb-4">
                  <span className="text-4xl">📋</span>
                </div>
                <p className="font-heading font-bold text-lg text-purple-400">You're on the waitlist</p>
                <p className="text-sm text-muted-foreground mt-1">If a spot opens up, the host can approve you.</p>
              </div>
            )}

            {entry.status === "requested" && (
              <div className="py-8 text-center">
                <div className="w-20 h-20 rounded-full bg-amber-500/20 flex items-center justify-center mx-auto mb-4">
                  <span className="text-4xl">⏳</span>
                </div>
                <p className="font-heading font-bold text-lg text-amber-400">Pending</p>
                <p className="text-sm text-muted-foreground mt-1">Waiting for host approval.</p>
              </div>
            )}
          </div>

          {/* Dashed separator */}
          <div className="relative px-4">
            <div className="border-t border-dashed border-border" />
            <div className="absolute -left-3 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full bg-background" />
            <div className="absolute -right-3 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full bg-background" />
          </div>

          {/* Details */}
          <div className="p-5 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">Guest</span>
              <span className="text-sm font-semibold text-foreground">{entry.guest_name}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">Status</span>
              <StatusBadge status={entry.status} />
            </div>
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">Date</span>
              <span className="text-sm text-foreground">{eventDate.format("ddd, MMM D")}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-xs text-muted-foreground">Time</span>
              <span className="text-sm text-foreground">{event.start_time}{timeSuffix(event)}</span>
            </div>
            {event.venue_name && (
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">Venue</span>
                <span className="text-sm text-foreground">{event.venue_name}</span>
              </div>
            )}
            {event.dress_code && (
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">Dress Code</span>
                <span className="text-sm text-foreground">{event.dress_code}</span>
              </div>
            )}
            {entry.plus_one && event.plus_one_allowed && (
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">Plus One</span>
                <span className="text-sm text-foreground">{entry.plus_one_name || "Yes"}</span>
              </div>
            )}
          </div>

          {/* Transfer section — only for usable, unscanned paid tickets.
              Free guestlist spots are tied to the approved guest and can't be
              handed off (also enforced server-side in initiateTicketTransfer). */}
          {isApproved && event.is_paid && (
            <div className="px-5 pb-5">
              {pendingTransfer ? (
                <div className="rounded-xl bg-amber-500/10 border border-amber-500/20 p-3">
                  <div className="flex items-center gap-2 text-amber-300 text-xs font-semibold mb-1">
                    <ClockIcon className="w-3.5 h-3.5" /> Pending transfer
                  </div>
                  <p className="text-xs text-amber-200/80 mb-2">
                    Sent to {pendingTransfer.recipient_name || pendingTransfer.recipient_email} — waiting for them to accept. Your QR is still valid for entry.
                  </p>
                  <Button variant="outline" size="sm" className="w-full h-9 rounded-lg text-xs" onClick={cancelPendingTransfer}>
                    Cancel transfer
                  </Button>
                </div>
              ) : (
                <Button variant="outline" className="w-full h-11 rounded-xl gap-2" onClick={() => setShowTransfer(true)}>
                  <Send className="w-4 h-4" /> Transfer ticket
                </Button>
              )}
              {hasMultiple && (
                <p className="text-[10px] text-muted-foreground text-center mt-2">Transferring: {ticketLabel}</p>
              )}
            </div>
          )}

          {/* Holographic sheen — screen blend leaves the white QR box (z-30) untinted */}
          <div
            className="pointer-events-none absolute inset-0 z-20 mix-blend-screen opacity-60 animate-holo-pan motion-reduce:animate-none"
            style={{ background: "linear-gradient(110deg, transparent 20%, hsl(270 90% 65% / 0.35) 35%, hsl(180 100% 50% / 0.35) 50%, hsl(320 90% 60% / 0.35) 65%, transparent 80%)", backgroundSize: "220% 220%" }}
          />
          <div
            className="pointer-events-none absolute inset-0 z-20 mix-blend-screen"
            style={{ background: "radial-gradient(circle at var(--mx, 50%) var(--my, 50%), rgba(255,255,255,0.35), transparent 45%)" }}
          />
          </div>
        </div>
        </div>
      </div>

      {showTransfer && (
        <TransferTicketDialog
          entry={entry}
          event={event}
          user={{ email: entry.guest_email }}
          onClose={() => setShowTransfer(false)}
          onTransferred={() => loadPendingTransfer(entry.id)}
        />
      )}
    </div>
  );
}