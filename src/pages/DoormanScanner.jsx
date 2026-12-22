import { useState, useEffect, useRef, useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { api } from "@/api/data";
import jsQR from "jsqr";
import { ArrowLeft, CheckCircle2, XCircle, RotateCcw, Ticket, ClipboardList, Hourglass, CloudOff, CircleHelp, Zap, Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import TicketSalesQR from "@/components/TicketSalesQR";
import { hapticSuccess, hapticError } from "@/lib/native";
import { centerSquare, visibleCrop } from "@/lib/liveQr";
import {
  SCAN_MODE_KEY, SPEED_NO_ANSWER_MS, checkInPass, createCheckInTracker, createRecentCheckIns, entryKey,
  lookupPass, passEntryId, readScanMode, rescanDelayMs, speedFlashMs, speedOutcome,
} from "@/lib/scanRequest";

// Decode every Nth frame: getImageData + jsQR per animation frame is the
// hottest thing on a phone at the door; every 2nd frame is still ~30 scans/s.
const DECODE_EVERY = 2;
// Camera diagnostics are for development only.
const SHOW_DEBUG = import.meta.env.DEV;
// No label for "error": the video area already says the camera is unavailable.
const CAMERA_LABEL = { starting: "Initializing camera...", active: "Camera ready" };
// Speed mode: how long the Undo chip stays after a check-in, and the "Undone" flash.
const UNDO_CHIP_MS = 15_000;
const UNDONE_MS = 1500;

// The event this scanner is open for, read at call time: the camera loop holds
// a closure from the first render, before the event state has loaded. Absent
// when the scanner is opened without an event, and the server then skips the check.
function scannerEventParam() {
  const eventId = new URLSearchParams(window.location.search).get("event_id");
  return eventId ? { event_id: eventId } : {};
}

// `doorLink` is set when the scanner is opened from a door scanner link
// (/scan, pages/DoorLinkScanner.jsx): { token, eventTitle, label, onDead }.
// The person has no account then. The token is sent with every scan, and the
// header shows the event and the link's name in place of Back, List and Sell.
export default function DoormanScanner({ doorLink = null }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [mode, setMode] = useState("scan");
  const [result, setResult] = useState(null);
  const [processing, setProcessing] = useState(false);
  const [cameraStatus, setCameraStatus] = useState("starting"); // starting, active, error
  const [debugMsg, setDebugMsg] = useState("");
  const [event, setEvent] = useState(null);
  const [showSell, setShowSell] = useState(false);
  // The event's door-sale token, fetched once the event loads. Non-null only
  // when this event has door tiers and the caller is an authorized door
  // operator — then the Sell QR becomes a door-sale QR that reveals them.
  const [doorToken, setDoorToken] = useState(null);
  // Bumped when the app returns to the foreground so the camera effect re-runs.
  const [cameraEpoch, setCameraEpoch] = useState(0);

  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const streamRef = useRef(null);
  const rafRef = useRef(null);
  const processingRef = useRef(false);
  const lastQrData = useRef("");

  // Speed (scan = checked in, the camera never stops) or Detail (look the pass
  // up, then tap Check In). Remembered on this phone. The camera loop reads
  // the ref: it holds a closure from the first render.
  const [scanMode, setScanModeState] = useState(() => {
    try { return readScanMode(window.localStorage.getItem(SCAN_MODE_KEY)); } catch { return readScanMode(null); }
  });
  const scanModeRef = useRef(scanMode);
  // Speed mode's overlay over the camera: { kind, data, qr, entryId } where kind
  // is "ok", "used", "invalid", "unsure", "wait", "noanswer" or "undone".
  const [flash, setFlash] = useState(null);
  const flashTimer = useRef(null);
  // The last green check-in, for the Undo chip under the camera.
  const [lastOk, setLastOk] = useState(null);
  const lastOkTimer = useRef(null);
  // Check-ins made on this phone since the scanner opened.
  const [sessionCount, setSessionCount] = useState(0);
  const [lastCheckInAt, setLastCheckInAt] = useState(null);
  // Passes this phone checked in a moment ago, ignored while still in front of the camera.
  const recentOk = useRef(null);
  if (!recentOk.current) recentOk.current = createRecentCheckIns();

  // A look-up got no answer from the server (after its one retry). This is not
  // a verdict on the pass: a neutral card shows over the camera, which goes on
  // scanning. It stays until the next answer.
  const [scanIssue, setScanIssue] = useState(false);
  const failStreak = useRef(0);
  // The camera reads no code before this time (performance.now()).
  const resumeAt = useRef(0);
  // Goes up when the door person leaves a result (Scan Next): an answer that
  // comes back after that must not change the screen.
  const scanSeq = useRef(0);
  // Check-ins from this phone that got no answer (lib/scanRequest.js).
  const checkIns = useRef(null);
  if (!checkIns.current) checkIns.current = createCheckInTracker();
  // Ticks once a second while "Too many attempts" counts down.
  const [, setClock] = useState(0);

  // One transport for both ways in. A link sends its token and no event id:
  // the server takes the event from the link.
  function send(body, { signal }) {
    return api.doorScan.send(doorLink ? body : { ...body, ...scannerEventParam() }, {
      doorLinkToken: doorLink?.token || null,
      signal,
    });
  }

  // An `already_used` answer, read against this phone's own unanswered
  // check-ins: it may be the check-in this phone sent a moment ago.
  // `shown` is the card on screen (it has the plus-one of the look-up).
  function readAlreadyUsed(data, qrData, shown, sentAt) {
    // The attempt was stored under the entry id of the look-up, or under the
    // code when the server sent no id.
    const keys = [entryKey(data, qrData), entryKey(shown, qrData), qrData];
    const key = keys.find((k) => checkIns.current.has(k)) || keys[0];
    const verdict = checkIns.current.judge(key, data, { sentAt });
    if (verdict === "confirmed") {
      return {
        ...(shown?.valid ? shown : {}),
        valid: true,
        checked_in: true,
        guest_name: data.guest_name || shown?.guest_name,
        event_name: data.event_name || shown?.event_name,
        unconfirmed: false,
        notice: null,
      };
    }
    return verdict === "unsure" ? { ...data, unsure: true } : data;
  }

  useEffect(() => {
    // A link holder cannot read the event (no account); the header text comes
    // with the link, and List and Sell stay hidden because `event` stays null.
    if (doorLink) return;
    const params = new URLSearchParams(window.location.search);
    const eid = params.get("event_id");
    if (eid) {
      api.entities.Event.filter({ id: eid })
        .then((r) => setEvent(r[0] || null))
        .catch(() => {});
    }
  }, []);

  // Door-sale token: present only when this event has door tiers (returns null
  // otherwise, so Sell falls back to the ordinary buy-tickets QR).
  useEffect(() => {
    if (!event?.id) return;
    let alive = true;
    api.entities.TicketTier.doorToken(event.id)
      .then((tok) => { if (alive) setDoorToken(tok); })
      .catch(() => {});
    return () => { alive = false; };
  }, [event?.id]);

  const stopEverything = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  }, []);

  // The camera runs for as long as the scanner is open, in both modes and
  // while a result is on screen, so the next guest never waits for it to start
  // again. `resumeAt` holds the decoding while a result is shown.
  useEffect(() => {
    let active = true;

    async function init() {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          // Without a size the browser gives 640x480, and a pass held at arm's
          // length is then under 2 px for each QR module. `ideal` is a
          // preference: a camera that cannot do 720p gives its nearest size,
          // and the request never fails with OverconstrainedError.
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });

        if (!active) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        streamRef.current = stream;
        const video = videoRef.current;
        video.srcObject = stream;
        video.setAttribute("playsinline", true);
        video.setAttribute("muted", true);

        await new Promise((resolve) => {
          video.onloadedmetadata = resolve;
        });
        await video.play();
        setCameraStatus("active");
        setDebugMsg(`Camera: ${video.videoWidth}x${video.videoHeight}`);

        let frame = 0;
        function tick() {
          if (!active || processingRef.current) {
            rafRef.current = requestAnimationFrame(tick);
            return;
          }
          frame += 1;
          if (frame % DECODE_EVERY === 0 && performance.now() >= resumeAt.current
            && video.readyState >= 2 && video.videoWidth > 0 && video.clientWidth > 0) {
            const canvas = canvasRef.current;
            if (canvas) {
              // Decode the centre square of the part of the frame that is on
              // screen: it is where the aiming frame is, and it keeps the
              // decode time the same when the camera box is tall.
              const { sx, sy, sw, sh } = centerSquare(visibleCrop(
                video.videoWidth, video.videoHeight, video.clientWidth, video.clientHeight,
              ));
              if (canvas.width !== sw) canvas.width = sw;
              if (canvas.height !== sh) canvas.height = sh;
              const ctx = canvas.getContext("2d", { willReadFrequently: true });
              ctx.drawImage(video, sx, sy, sw, sh, 0, 0, sw, sh);
              const imageData = ctx.getImageData(0, 0, sw, sh);
              const code = jsQR(imageData.data, imageData.width, imageData.height, {
                inversionAttempts: "attemptBoth",
              });
              if (code && code.data && performance.now() >= resumeAt.current) {
                setDebugMsg(`Found: ${code.data.substring(0, 20)}...`);
                // The camera stays on during the request and while a result
                // shows (the loop does not decode then), so the next pass is
                // read the moment the door is ready for it.
                handleScannedData(code.data);
              }
            }
          }
          rafRef.current = requestAnimationFrame(tick);
        }

        rafRef.current = requestAnimationFrame(tick);
      } catch (err) {
        setCameraStatus("error");
        setDebugMsg(`Camera error: ${err.message}`);
      }
    }

    init();

    // iOS suspends the camera when the app is backgrounded (and the WebView
    // fires visibilitychange). Release the track, then restart on return.
    function onVisibility() {
      if (document.visibilityState === "hidden") {
        active = false;
        stopEverything();
      } else if (document.visibilityState === "visible" && !streamRef.current) {
        setCameraStatus("starting");
        setDebugMsg("");
        setCameraEpoch((n) => n + 1);
      }
    }
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      active = false;
      document.removeEventListener("visibilitychange", onVisibility);
      stopEverything();
    };
  }, [cameraEpoch]);

  // Warm the check-in service when the scanner opens, and again when the
  // phone comes back to it, so the first guest does not wait for the service
  // to start. The answer is not used; an older server just says there is no
  // QR data, which warms it all the same.
  useEffect(() => {
    const warm = () => {
      send({ action: "ping" }, { signal: AbortSignal.timeout(8000) }).catch(() => {});
    };
    warm();
    const onVisible = () => { if (document.visibilityState === "visible") warm(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
    // Once per scanner page.
  }, []);

  // Timers of the speed overlay and the Undo chip end with the scanner.
  useEffect(() => () => {
    clearTimeout(flashTimer.current);
    clearTimeout(lastOkTimer.current);
  }, []);

  async function handleScannedData(data) {
    if (processingRef.current) return;
    if (scanModeRef.current === "speed") {
      await speedScan(data);
      return;
    }
    // The guest this phone just checked in, still holding the pass up.
    const pid = passEntryId(data);
    if (pid && recentOk.current.ignores(pid)) return;
    processingRef.current = true;
    setProcessing(true);
    lastQrData.current = data;
    const seq = scanSeq.current;
    const sentAt = performance.now();

    const out = await lookupPass(send, { qr_data: data });
    if (seq !== scanSeq.current) return; // the door person moved on

    if (out.kind === "failed") {
      // No answer, twice. Not a bad ticket: say so, and scan again.
      failStreak.current += 1;
      resumeAt.current = performance.now() + rescanDelayMs(failStreak.current);
      lastQrData.current = "";
      setScanIssue(true);
      setResult(null);
      setMode("scan");
      hapticError();
    } else {
      failStreak.current = 0;
      setScanIssue(false);
      // The link was turned off or has ended: the page shows that, not a result.
      if (out.data.link_state) doorLink?.onDead?.(out.data);
      const shown = out.kind === "answer" && out.data.already_used
        ? readAlreadyUsed(out.data, data, null, sentAt)
        : out.data;
      setResult(out.kind === "rate_limited" ? { ...shown, retry_at: Date.now() + shown.retry_after * 1000 } : shown);
      // The camera keeps running behind the result; it reads nothing until Scan Next.
      resumeAt.current = Infinity;
      setMode("result");
      if (shown.valid) hapticSuccess(); else hapticError();
    }
    setProcessing(false);
    processingRef.current = false;
  }

  async function handleCheckInAction() {
    if (!lastQrData.current || processing) return;
    const data = lastQrData.current;
    const seq = scanSeq.current;
    const shown = result;
    const key = entryKey(shown, data);
    setProcessing(true);
    const sentAt = performance.now();
    // One try, never repeated here: see lib/scanRequest.js.
    const out = await checkInPass(send, { qr_data: data, action: "check_in" });
    // Remembered also when the door person has moved on: the guest may come back.
    if (out.kind === "failed") checkIns.current.failed(key, sentAt);
    else if (out.kind === "answer" && out.data.valid) checkIns.current.forget(key);
    if (seq !== scanSeq.current) {
      // Scan Next was tapped meanwhile. A check-in that went through still
      // counts, and its pass is ignored while the guest still holds it up.
      if (out.kind === "answer" && out.data.valid && out.data.checked_in) {
        recentOk.current.add(out.data.entry_id || shown?.entry_id || passEntryId(data));
        countCheckIn();
      }
      return;
    }

    if (out.kind === "failed") {
      // The check-in may or may not be recorded. Keep the guest on screen.
      setResult((r) => ({ ...r, unconfirmed: true, notice: null }));
      hapticError();
    } else if (out.kind === "rate_limited") {
      // Keep the valid pass on screen so Check In can be tapped again.
      setResult((r) => ({ ...r, unconfirmed: false, notice: out.data.error }));
      hapticError();
    } else {
      if (out.data.link_state) doorLink?.onDead?.(out.data);
      const next = out.data.already_used ? readAlreadyUsed(out.data, data, shown, sentAt) : out.data;
      if (next.valid && next.checked_in) {
        countCheckIn();
        // Scan Next is instant now: the guest just let in may still hold the
        // pass up. Ignore it, as speed mode does.
        recentOk.current.add(next.entry_id || shown?.entry_id || passEntryId(data));
      }
      setResult(next);
      if (next.valid) hapticSuccess(); else hapticError();
    }
    setProcessing(false);
  }

  // "Too many attempts" (only a scanner link can get it): send the same code again.
  async function retryScan() {
    if (!lastQrData.current || processing) return;
    processingRef.current = false;
    await handleScannedData(lastQrData.current);
  }

  function resetScanner() {
    scanSeq.current += 1;
    setResult(null);
    setMode("scan");
    lastQrData.current = "";
    processingRef.current = false;
    setProcessing(false);
    resumeAt.current = 0;
    resumeCamera();
  }

  // The camera was kept on; start it again only if it stopped meanwhile (the
  // track ended, or the browser paused the hidden video).
  function resumeCamera() {
    const track = streamRef.current?.getVideoTracks?.()[0];
    if (!streamRef.current || !track || track.readyState === "ended") {
      setCameraStatus("starting");
      setDebugMsg("");
      setCameraEpoch((n) => n + 1);
      return;
    }
    const video = videoRef.current;
    if (video && video.paused) video.play().catch(() => {});
  }

  function countCheckIn() {
    setSessionCount((n) => n + 1);
    setLastCheckInAt(new Date());
  }

  function setScanMode(next) {
    if (next === scanModeRef.current) return;
    scanModeRef.current = next;
    setScanModeState(next);
    try { window.localStorage.setItem(SCAN_MODE_KEY, next); } catch { /* private mode: not remembered */ }
    clearTimeout(flashTimer.current);
    setFlash(null);
    setScanIssue(false);
    resetScanner();
  }

  // --- Speed mode -----------------------------------------------------------
  // One request per guest: the scan checks in (action "check_in"). The server
  // checks the pass exactly as for a look-up, and a used or wrong pass is
  // refused there, so nothing is skipped; only the tap is gone.

  function showFlash(next, holdMs) {
    clearTimeout(flashTimer.current);
    setFlash(next);
    if (holdMs == null) {
      // Stays (and the camera reads nothing) until the door taps it.
      resumeAt.current = Infinity;
      return;
    }
    resumeAt.current = performance.now() + holdMs;
    flashTimer.current = setTimeout(() => setFlash((f) => (f === next ? null : f)), holdMs);
  }

  function dismissFlash() {
    clearTimeout(flashTimer.current);
    // The door has dealt with this pass (for "unsure": confirmed it with the
    // guest). If it is still in view, reading it again would show the same
    // card, or "Already used" for a guest just confirmed: ignore it until it
    // has been out of view.
    setFlash((f) => {
      if (f && f.kind !== "wait" && f.kind !== "noanswer") {
        const id = f.entryId || (f.qr ? passEntryId(f.qr) : null);
        if (id) recentOk.current.add(id);
      }
      return null;
    });
    resumeAt.current = 0;
  }

  async function speedScan(data) {
    const pid = passEntryId(data);
    // The guest just let in is still holding the pass up: say nothing.
    if (pid && recentOk.current.ignores(pid)) return;
    processingRef.current = true;
    setProcessing(true);
    const seq = scanSeq.current;
    const key = pid || data;
    const sentAt = performance.now();
    const out = await checkInPass(send, { qr_data: data, action: "check_in" });
    if (out.kind === "failed") checkIns.current.failed(key, sentAt);
    if (seq !== scanSeq.current) {
      // The mode was switched meanwhile (that reset processingRef, which may
      // now belong to the new mode's request: leave it). A check-in that went
      // through still counts, and its pass is still ignored while in view.
      if (out.kind === "answer" && out.data.valid && out.data.checked_in) {
        recentOk.current.add(out.data.entry_id || pid);
        countCheckIn();
      }
      return;
    }
    processingRef.current = false;
    setProcessing(false);

    if (out.kind === "failed") {
      // Maybe recorded, maybe not: scan the pass again. The tracker then
      // tells this phone's own check-in from a ticket someone else used.
      failStreak.current += 1;
      showFlash({ kind: "noanswer", qr: data }, SPEED_NO_ANSWER_MS);
      // The same pass can be scanned again at once; failures in a row wait a little.
      resumeAt.current = performance.now() + rescanDelayMs(failStreak.current);
      hapticError();
      return;
    }
    failStreak.current = 0;
    const answer = out.data;
    if (answer.link_state) {
      doorLink?.onDead?.(answer);
      return;
    }
    if (out.kind === "rate_limited") {
      showFlash({ kind: "wait", data: answer, retryAt: Date.now() + answer.retry_after * 1000 }, null);
      hapticError();
      return;
    }

    let verdict = null;
    const entryId = answer.entry_id || pid;
    if (answer.already_used) {
      const k = [entryId, key].find((x) => x && checkIns.current.has(x)) || entryId || key;
      verdict = checkIns.current.judge(k, answer, { sentAt });
    } else if (answer.valid) {
      checkIns.current.forget(key);
      if (entryId) checkIns.current.forget(entryId);
    }
    const kind = speedOutcome(answer, verdict);
    if (kind === "ok") {
      recentOk.current.add(entryId);
      countCheckIn();
      hapticSuccess();
      const shown = { kind, data: answer, qr: data, entryId };
      showFlash(shown, speedFlashMs(answer));
      clearTimeout(lastOkTimer.current);
      setLastOk(shown);
      lastOkTimer.current = setTimeout(() => setLastOk((l) => (l === shown ? null : l)), UNDO_CHIP_MS);
    } else {
      hapticError();
      showFlash({ kind, data: answer, qr: data, entryId }, null);
    }
  }

  // Undo the last green check-in (a mis-scan). Signed-in staff undo by entry
  // id; a scanner link must send the pass itself (a live code stays valid for
  // about a minute, longer than the Undo chip shows).
  async function undoLast() {
    const last = lastOk;
    if (!last || processingRef.current) return;
    processingRef.current = true;
    setProcessing(true);
    clearTimeout(lastOkTimer.current);
    const body = !doorLink && last.entryId
      ? { guestlist_entry_id: last.entryId, action: "uncheck" }
      : { qr_data: last.qr, action: "uncheck" };
    const out = await checkInPass(send, body);
    processingRef.current = false;
    setProcessing(false);
    setLastOk(null);
    if (out.kind === "answer" && out.data.valid && out.data.unchecked) {
      // Keep ignoring this pass until it has left the view: the guest is often
      // still holding it up, and reading it again would check them back in.
      recentOk.current.add(last.entryId);
      setSessionCount((n) => Math.max(0, n - 1));
      showFlash({ kind: "undone", data: out.data }, UNDONE_MS);
      return;
    }
    hapticError();
    showFlash({
      kind: "invalid",
      data: {
        valid: false,
        guest_name: last.data?.guest_name,
        error: out.kind === "answer" && out.data.error
          ? `Couldn't undo: ${out.data.error}`
          : "Couldn't undo. Undo it from the guest list.",
      },
    }, null);
  }

  // Seconds until the server takes requests again after "Too many attempts".
  const waitSeconds = result?.rate_limited && result.retry_at
    ? Math.max(0, Math.ceil((result.retry_at - Date.now()) / 1000))
    : 0;
  useEffect(() => {
    if (waitSeconds <= 0) return;
    const t = setTimeout(() => setClock((n) => n + 1), 1000);
    return () => clearTimeout(t);
  });

  // Neutral results: not a verdict on the pass. Sky blue, so they look like
  // none of valid (green), already used (amber) and invalid (red).
  const unconfirmed = !!(result?.valid && !result.checked_in && result.unconfirmed);
  const unsure = !!(result && !result.valid && result.unsure);

  const cameraLabel = SHOW_DEBUG && debugMsg ? debugMsg : CAMERA_LABEL[cameraStatus];

  return (
    // .scanner-screen (index.css) is exactly one screen tall, so the camera
    // and the hint fit with no scroll, in browsers and in the app.
    <div className="scanner-screen bg-black text-white flex flex-col">
      {/* Header */}
      <div className="flex items-center gap-3 px-4 pt-4 pb-2 z-10">
        {!doorLink && (
          <Button variant="ghost" size="icon" className="rounded-full text-white hover:bg-white/10" onClick={() => {
            // Back to where the scanner was opened from (door list, staff hub);
            // the door list when it was opened directly from a link.
            if (window.history.state?.idx > 0) navigate(-1);
            else navigate(event ? `/event/${event.id}/door` : "/");
          }}>
            <ArrowLeft className="w-5 h-5" />
          </Button>
        )}
        {doorLink ? (
          <div className="min-w-0 py-0.5">
            <h1 className="font-heading font-bold text-lg leading-tight truncate">{doorLink.eventTitle}</h1>
            <p className="text-xs text-zinc-400 truncate">Door scanner · {doorLink.label}</p>
          </div>
        ) : (
          // Hidden on a narrow phone: the mode switch, List and Sell need the room.
          <h1 className="font-heading font-bold text-lg hidden sm:block">Door Scanner</h1>
        )}
        <ModeSwitch value={scanMode} onChange={setScanMode} />
        {event && (
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="text-emerald-400 hover:bg-emerald-500/10 hover:text-emerald-400"
              aria-label="Guest list"
              onClick={() => (location.state?.fromDoor
                ? navigate(-1)
                : navigate(`/event/${event.id}/door`))}
            >
              <ClipboardList className="w-4 h-4" /> <span className="hidden sm:inline">List</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="text-amber-400 hover:bg-amber-500/10 hover:text-amber-400"
              aria-label="Sell tickets"
              onClick={() => setShowSell(true)}
            >
              <Ticket className="w-4 h-4" /> <span className="hidden sm:inline">Sell</span>
            </Button>
          </div>
        )}
      </div>

      {/* Mounted for as long as the scanner is open: the camera keeps running
          behind a Detail result, so Scan Next is instant. */}
      <div className={mode === "scan" ? "flex-1 flex flex-col" : "hidden"}>
          {/* Camera View: fills the screen between the header and the hint.
              The video is absolute so it takes the box size on every browser. */}
          <div className="relative flex-1 min-h-[240px] mx-4 rounded-2xl overflow-hidden bg-zinc-900">
            <video
              ref={videoRef}
              className="absolute inset-0 w-full h-full object-cover"
              playsInline
              muted
              autoPlay
            />
            <canvas ref={canvasRef} className="hidden" />

            {cameraStatus === "error" && (
              <div className="absolute inset-0 flex items-center justify-center bg-zinc-900">
                <p className="text-red-400 text-sm px-4 text-center">Camera access denied or unavailable</p>
              </div>
            )}

            {/* Scanning overlay. The frame is about 45% of the width on purpose:
                a pass that fills it is about 15 cm away, where every iPhone
                camera can focus. A larger frame makes staff move too close. */}
            <div className="absolute inset-0 flex items-center justify-center">
              <div className="w-40 h-40 border-2 border-white/30 rounded-3xl relative">
                <div className="absolute top-0 left-0 w-8 h-8 border-t-2 border-l-2 border-primary rounded-tl-xl" />
                <div className="absolute top-0 right-0 w-8 h-8 border-t-2 border-r-2 border-primary rounded-tr-xl" />
                <div className="absolute bottom-0 left-0 w-8 h-8 border-b-2 border-l-2 border-primary rounded-bl-xl" />
                <div className="absolute bottom-0 right-0 w-8 h-8 border-b-2 border-r-2 border-primary rounded-br-xl" />
                <div className="absolute inset-x-4 h-0.5 bg-primary/60 top-1/2 animate-pulse" />
              </div>
            </div>

            {/* The last look-up got no answer. Over the camera, so the layout
                does not move and the same pass can be scanned again at once. */}
            {scanIssue && (
              <div
                data-testid="scan-no-answer"
                role="status"
                className="absolute top-3 inset-x-3 rounded-2xl border-2 border-sky-400/50 bg-slate-950/90 px-4 py-3 flex items-center gap-3 text-left"
              >
                <CloudOff className="w-8 h-8 shrink-0 text-sky-300" />
                <div className="min-w-0">
                  <h2 className="font-heading font-bold text-base text-sky-200 leading-tight">Couldn't check this pass</h2>
                  <p className="text-sm text-sky-100/80 leading-snug">No answer from the server. Scan it again.</p>
                </div>
              </div>
            )}

            <div className="absolute bottom-3 left-0 right-0 text-center">
              <p className="text-xs text-white/70">
                {processing ? (scanMode === "speed" ? "Checking in..." : "Checking the pass...") : "Point at guest's QR code"}
              </p>
            </div>

            {flash && <SpeedFlash flash={flash} onDismiss={dismissFlash} viaLink={!!doorLink} />}
          </div>

          {/* Hint, Undo, count and camera status */}
          <div className="px-4 pt-3 text-center" style={{ paddingBottom: "max(1rem, env(safe-area-inset-bottom))" }}>
            {scanMode === "speed" && lastOk && !flash ? (
              <button
                type="button"
                data-testid="speed-undo"
                onClick={undoLast}
                disabled={processing}
                className="mx-auto mb-2 flex max-w-full items-center gap-2 rounded-full border border-zinc-700 bg-zinc-900 px-4 py-2 text-sm text-white disabled:opacity-50"
              >
                <Undo2 className="w-4 h-4 shrink-0" />
                <span className="truncate">Undo {lastOk.data?.guest_name || "last check-in"}</span>
              </button>
            ) : (
              <p className="text-xs text-zinc-400">Hold the phone about 20 cm from the guest's screen</p>
            )}
            <p className="text-xs text-zinc-500 mt-1" data-testid="session-count">
              <span className="font-semibold text-white">{sessionCount}</span> checked in on this phone
              {lastCheckInAt && <> · last {lastCheckInAt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}</>}
            </p>
            {cameraLabel && (
              <p className="text-[10px] text-zinc-600 mt-1 truncate">{cameraLabel}</p>
            )}
          </div>
      </div>

      {mode === "result" && result && (
        <div className="flex-1 flex flex-col items-center justify-center px-6 pb-8">
          <div className={`w-full max-w-sm rounded-3xl text-center border-2 ${unconfirmed || unsure ? "p-6" : "p-8"} ${
            unconfirmed || unsure
              ? "bg-sky-500/10 border-sky-400/40"
              : result.valid
              ? "bg-emerald-500/10 border-emerald-500/30"
              : result.rate_limited
              ? "bg-zinc-500/10 border-zinc-500/30"
              : result.already_used
              ? "bg-amber-500/10 border-amber-500/30"
              : "bg-red-500/10 border-red-500/30"
          }`}>
            {unconfirmed ? (
              // The check-in request got no answer: it may or may not be recorded.
              <div data-testid="checkin-unconfirmed">
                <CloudOff className="w-12 h-12 text-sky-300 mx-auto mb-3" />
                <h2 className="font-heading font-bold text-xl leading-tight text-sky-200 mb-1">Couldn't confirm the check-in</h2>
                <p className="text-sm text-sky-100/80 mt-3">Tap Check In again.</p>
              </div>
            ) : unsure ? (
              // Checked in a moment ago, and this phone cannot tell by whom.
              <div data-testid="checkin-unsure">
                <CircleHelp className="w-12 h-12 text-sky-300 mx-auto mb-3" />
                <h2 className="font-heading font-bold text-xl leading-tight text-sky-200 mb-1">Checked in a moment ago</h2>
                <p className="text-sm text-sky-100/80 mt-3">This pass was checked in a moment ago. Confirm with the guest.</p>
              </div>
            ) : result.valid ? (
              <>
                <CheckCircle2 className="w-16 h-16 text-emerald-400 mx-auto mb-4" />
                <h2 className="font-heading font-bold text-2xl text-emerald-400 mb-1">
                  {result.checked_in ? "Checked In!" : "Valid"}
                </h2>
              </>
            ) : result.rate_limited ? (
              // Not a verdict on the pass: the server asked this scanner to slow down.
              <>
                <Hourglass className="w-16 h-16 text-zinc-300 mx-auto mb-4" />
                <h2 className="font-heading font-bold text-2xl text-zinc-200 mb-1">Wait a moment</h2>
                <p className="text-sm text-zinc-300 mt-3">{result.error}</p>
              </>
            ) : result.already_used ? (
              <>
                <XCircle className="w-16 h-16 text-amber-400 mx-auto mb-4" />
                <h2 className="font-heading font-bold text-2xl text-amber-400 mb-1">Already Used</h2>
              </>
            ) : (
              <>
                <XCircle className="w-16 h-16 text-red-400 mx-auto mb-4" />
                <h2 className="font-heading font-bold text-2xl text-red-400 mb-1">Invalid</h2>
              </>
            )}

            {result.guest_name && (
              <p className="text-xl font-semibold text-white mt-4">{result.guest_name}</p>
            )}
            {result.event_name && (
              <p className="text-sm text-zinc-400 mt-1">{result.event_name}</p>
            )}
            {!unconfirmed && !unsure && !result.rate_limited && <PassDetails data={result} />}
            {result.already_used && result.checked_in_at_display && !unsure && (
              <p className="text-sm text-amber-300 mt-3 bg-amber-500/10 rounded-xl px-4 py-2">
                {result.message || result.error}
              </p>
            )}
            {result.error && !result.already_used && !result.rate_limited && (
              <p className="text-sm text-red-400 mt-3 bg-red-500/10 rounded-xl px-4 py-2">{result.error}</p>
            )}
            {result.plus_one && (
              <p className="text-sm text-amber-400 mt-3">+1: {result.plus_one_name || "Yes"}</p>
            )}
            {result.status && !result.checked_in && !unsure && !unconfirmed && (
              <p className="text-xs text-zinc-500 mt-2 uppercase tracking-wider">Status: {result.status}</p>
            )}
            {result.valid && result.notice && (
              <p className="text-sm text-zinc-200 mt-3 bg-zinc-500/20 rounded-xl px-4 py-2">{result.notice}</p>
            )}
          </div>

          <div className="w-full max-w-sm mt-6 space-y-3">
            {/* One main button: Check In for a valid pass, Try again when the
                server asked a scanner link to slow down. */}
            {((result.valid && !result.checked_in) || result.rate_limited) && (
              <Button
                className={`w-full h-14 rounded-xl font-bold text-lg ${result.rate_limited ? "" : "bg-emerald-600 hover:bg-emerald-500"}`}
                onClick={result.rate_limited ? retryScan : handleCheckInAction}
                disabled={processing || waitSeconds > 0}
              >
                {result.rate_limited
                  ? (processing ? "Checking..." : waitSeconds > 0 ? `Try again in ${waitSeconds}s` : "Try again")
                  : (processing ? "Checking in..." : unconfirmed ? "✓ Check In again" : "✓ Check In Guest")}
              </Button>
            )}
            <Button
              variant="outline"
              className="w-full h-12 rounded-xl font-semibold border-zinc-700 text-white hover:bg-zinc-800"
              onClick={resetScanner}
            >
              <RotateCcw className="w-4 h-4 mr-2" /> Scan Next
            </Button>
          </div>
        </div>
      )}

      {event && showSell && <TicketSalesQR event={event} doorToken={doorToken} onClose={() => setShowSell(false)} />}
    </div>
  );
}

// Speed / Detail, top right. Speed: the scan checks the guest in. Detail: look
// at the pass first, then tap Check In.
function ModeSwitch({ value, onChange }) {
  return (
    <div role="radiogroup" aria-label="Scan mode" className="ml-auto flex shrink-0 rounded-full bg-zinc-900 p-0.5 text-xs font-bold">
      {[["speed", "Speed"], ["detail", "Detail"]].map(([id, label]) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={value === id}
          data-testid={`scan-mode-${id}`}
          onClick={() => onChange(id)}
          className={`flex items-center gap-1 rounded-full px-3 py-1.5 ${value === id ? "bg-primary text-primary-foreground" : "text-zinc-400"}`}
        >
          {id === "speed" && <Zap className="w-3.5 h-3.5" />}
          {label}
        </button>
      ))}
    </div>
  );
}

const SOURCE_LABEL = { bought: "Bought a ticket", request: "Guest-list request", added: "Added by the host" };

// The ticket and (signed-in staff only) how the guest got on the list and their
// Instagram, as validateQR sends them. Nothing shows for a field it did not send.
function PassDetails({ data, compact = false }) {
  const rows = [
    ["Ticket", data.ticket_name],
    ["Entry", data.ticket_note],
    ["From", SOURCE_LABEL[data.entry_source]],
    ["Instagram", data.guest_instagram ? `@${String(data.guest_instagram).replace(/^@/, "")}` : null],
  ].filter(([, v]) => v);
  if (!rows.length) return null;
  if (compact) {
    return <p className="text-sm opacity-90 mt-1 leading-snug">{[data.ticket_name, data.ticket_note].filter(Boolean).join(" · ")}</p>;
  }
  return (
    <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-left text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-zinc-400">{k}</dt>
          <dd className="text-white font-medium break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

// Speed mode's answer, over the camera. Green and "Undone" clear by themselves;
// the rest stay until tapped, so the door deals with them.
const FLASH_STYLE = {
  ok: "bg-emerald-500/95 text-white",
  undone: "bg-zinc-700/95 text-white",
  used: "bg-amber-600/95 text-white",
  invalid: "bg-red-600/95 text-white",
  unsure: "bg-sky-700/95 text-white",
  wait: "bg-zinc-800/95 text-white",
  noanswer: "bg-sky-900/95 text-white",
};

function SpeedFlash({ flash, onDismiss, viaLink = false }) {
  const { kind, data = {} } = flash;
  const [, setTick] = useState(0);
  const waitLeft = kind === "wait" && flash.retryAt ? Math.max(0, Math.ceil((flash.retryAt - Date.now()) / 1000)) : 0;
  useEffect(() => {
    if (kind !== "wait" || waitLeft <= 0) return undefined;
    const t = setTimeout(() => setTick((n) => n + 1), 1000);
    return () => clearTimeout(t);
  });
  const sticky = kind === "used" || kind === "invalid" || kind === "unsure" || kind === "wait";
  const canDismiss = kind !== "wait" || waitLeft <= 0;

  let icon = <XCircle className="w-14 h-14" />;
  let title = "Invalid";
  let line = data.error || null;
  if (kind === "ok") {
    icon = <CheckCircle2 className="w-16 h-16" />;
    title = "Checked in";
    line = null;
  } else if (kind === "undone") {
    icon = <Undo2 className="w-12 h-12" />;
    title = "Check-in undone";
    line = null;
  } else if (kind === "used") {
    title = "Already used";
    // "Already checked in at 21 Dec 2026, 23:12", and by whom when the server
    // says: the same account (or scanner link) as this scanner, or not. Several
    // phones can share an account, so it never says "this phone".
    const by = data.checked_in_by_caller === true
      ? (viaLink ? " by this link" : " by you")
      : data.checked_in_by_caller === false ? " by someone else" : "";
    line = `${data.message || data.error || "This ticket has already been used"}${by}`;
  } else if (kind === "unsure") {
    icon = <CircleHelp className="w-14 h-14" />;
    title = "Checked in a moment ago";
    line = "Confirm with the guest.";
  } else if (kind === "wait") {
    icon = <Hourglass className="w-14 h-14" />;
    title = "Wait a moment";
    line = data.error;
  } else if (kind === "noanswer") {
    icon = <CloudOff className="w-14 h-14" />;
    title = "No answer";
    line = "Scan the pass again.";
  }

  return (
    <button
      type="button"
      data-testid={`speed-flash-${kind}`}
      aria-live="assertive"
      onClick={canDismiss ? onDismiss : undefined}
      className={`absolute inset-0 z-20 flex flex-col items-center justify-center px-5 text-center ${FLASH_STYLE[kind] || FLASH_STYLE.invalid}`}
    >
      {icon}
      <p className="font-heading font-extrabold text-2xl mt-2 leading-tight">{title}</p>
      {data.guest_name && kind !== "wait" && <p className="text-xl font-bold mt-3 break-words">{data.guest_name}</p>}
      {(kind === "ok" || kind === "used") && <PassDetails data={data} compact />}
      {kind === "ok" && data.plus_one && (
        <p className="mt-3 rounded-full bg-black/25 px-4 py-1.5 text-base font-bold">+1 {data.plus_one_name || "guest"}</p>
      )}
      {line && <p className="text-sm mt-3 opacity-95 max-w-xs">{line}</p>}
      {sticky && (
        <p className="mt-5 rounded-xl border border-white/50 bg-black/20 px-4 py-2 text-sm font-bold">
          {kind === "wait" && waitLeft > 0 ? `Try again in ${waitLeft}s` : "Tap to scan next"}
        </p>
      )}
    </button>
  );
}

