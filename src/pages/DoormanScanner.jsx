import { useState, useEffect, useRef, useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { api } from "@/api/data";
import jsQR from "jsqr";
import { ArrowLeft, CheckCircle2, XCircle, RotateCcw, Ticket, ClipboardList, Hourglass, CloudOff, CircleHelp } from "lucide-react";
import { Button } from "@/components/ui/button";
import TicketSalesQR from "@/components/TicketSalesQR";
import { hapticSuccess, hapticError } from "@/lib/native";
import { centerSquare, visibleCrop } from "@/lib/liveQr";
import { checkInPass, createCheckInTracker, entryKey, lookupPass, rescanDelayMs } from "@/lib/scanRequest";

// Decode every Nth frame: getImageData + jsQR per animation frame is the
// hottest thing on a phone at the door; every 2nd frame is still ~30 scans/s.
const DECODE_EVERY = 2;
// Camera diagnostics are for development only.
const SHOW_DEBUG = import.meta.env.DEV;
// No label for "error": the video area already says the camera is unavailable.
const CAMERA_LABEL = { starting: "Initializing camera...", active: "Camera ready" };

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

  useEffect(() => {
    if (mode !== "scan") return;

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
          if (frame % DECODE_EVERY === 0 && video.readyState >= 2 && video.videoWidth > 0) {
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
                // The camera stays on during the look-up (the loop does not
                // decode while it runs), so a look-up with no answer goes
                // straight back to scanning. A result stops the camera.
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
  }, [mode, cameraEpoch]);

  async function handleScannedData(data) {
    if (processingRef.current) return;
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
    if (seq !== scanSeq.current) return;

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
    setCameraStatus("starting");
    setDebugMsg("");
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
          <h1 className="font-heading font-bold text-lg">Door Scanner</h1>
        )}
        {event && (
          <div className="ml-auto flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="text-emerald-400 hover:bg-emerald-500/10 hover:text-emerald-400"
              onClick={() => (location.state?.fromDoor
                ? navigate(-1)
                : navigate(`/event/${event.id}/door`))}
            >
              <ClipboardList className="w-4 h-4" /> List
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="text-amber-400 hover:bg-amber-500/10 hover:text-amber-400"
              onClick={() => setShowSell(true)}
            >
              <Ticket className="w-4 h-4" /> Sell
            </Button>
          </div>
        )}
      </div>

      {mode === "scan" && (
        <div className="flex-1 flex flex-col">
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
              <p className="text-xs text-white/70">{processing ? "Checking the pass..." : "Point at guest's QR code"}</p>
            </div>
          </div>

          {/* Hint and camera status */}
          <div className="px-4 pt-3 text-center" style={{ paddingBottom: "max(1rem, env(safe-area-inset-bottom))" }}>
            <p className="text-xs text-zinc-400">Hold the phone about 20 cm from the guest's screen</p>
            {cameraLabel && (
              <p className="text-[10px] text-zinc-600 mt-1 truncate">{cameraLabel}</p>
            )}
          </div>
        </div>
      )}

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