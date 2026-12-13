import { useCallback, useEffect, useState } from "react";
import { ScanLine } from "lucide-react";
import { api } from "@/api/data";
import { Button } from "@/components/ui/button";
import { getDoorLinkToken } from "@/lib/doorLinkCapture";
import DoormanScanner from "./DoormanScanner";

// /scan: the door scanner for someone who got a scanner link from the host and
// has no account. The token came in the URL fragment and is already out of the
// address bar (lib/doorLinkCapture.js). This page asks the server what the link
// is for, then shows the scanner for that one event and nothing else of the
// app. Every other case is a plain full-screen message with no camera:
//   - no token, or a token that lost characters on the way  -> "incomplete"
//   - the link is off (turned off, event over or cancelled), on load or in the
//     middle of scanning                                     -> "turned off"
//   - a whole token that is not a link                       -> "does not work"
//   - the server says to slow down                           -> "too many attempts"
const OFF_REASON = {
  cancelled: "The event was cancelled.",
  expired: "The event is over.",
};

export default function DoorLinkScanner() {
  // "/scan/…" is a link that was changed on the way; a stored token of an
  // earlier link must not open in its place.
  const [token] = useState(() => (/^\/scan\/?$/.test(window.location.pathname) ? getDoorLinkToken() : null));
  // null while loading; then the server's answer ({ state, … }).
  const [info, setInfo] = useState(null);
  const [offline, setOffline] = useState(false);

  const load = useCallback(() => {
    if (!token) return;
    setOffline(false);
    setInfo(null);
    api.doorLinks.info(token).then(setInfo).catch(() => setOffline(true));
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  if (!token) {
    return (
      <Message
        testId="door-link-incomplete"
        title="This scanner link is incomplete"
        text="Ask the host to show you the QR code, or to send the link again."
      />
    );
  }
  if (offline) {
    return (
      <Message
        testId="door-link-offline"
        title="No connection"
        text="The scanner could not reach DoorMan. Check your signal and try again."
        onRetry={load}
      />
    );
  }
  if (!info) {
    return (
      <div className="scanner-screen bg-black flex items-center justify-center">
        <div className="w-8 h-8 border-4 border-white/20 border-t-white rounded-full animate-spin" />
      </div>
    );
  }
  if (info.rate_limited) {
    return (
      <Message testId="door-link-limited" title="Too many attempts" text="Wait a moment and try again." onRetry={load} />
    );
  }
  // The link was working and is not any more, or it was already off when the
  // page opened. One screen for all of these, so it never looks like a bad ticket.
  if (info.dead || ["revoked", "expired", "cancelled"].includes(info.state)) {
    return (
      <Message
        testId="door-link-off"
        title="This scanner link has been turned off"
        text="Ask the host for a new one."
        note={OFF_REASON[info.state]}
      />
    );
  }
  if (info.state !== "ok") {
    return (
      <Message
        testId="door-link-invalid"
        title="This scanner link does not work"
        text="Ask the host to show you the QR code, or to send the link again."
      />
    );
  }
  return (
    <DoormanScanner
      doorLink={{
        token,
        eventTitle: info.event_title,
        label: info.label,
        // validateQR refused the link in the middle of the night (turned off,
        // event over, cancelled or deleted). The scanner goes away, and its
        // camera with it; the message takes the whole screen.
        onDead: (refused) => setInfo({ dead: true, state: refused.link_state }),
      }}
    />
  );
}

function Message({ title, text, note = "", testId = undefined, onRetry = null }) {
  return (
    <div data-testid={testId} className="scanner-screen bg-black text-white flex flex-col items-center justify-center px-8 text-center">
      <span className="w-14 h-14 rounded-2xl bg-white/10 grid place-items-center mb-5">
        <ScanLine className="w-7 h-7 text-zinc-300" />
      </span>
      <h1 className="font-heading font-bold text-xl">{title}</h1>
      <p className="text-sm text-zinc-400 mt-2 max-w-xs">{text}</p>
      {note && <p className="text-xs text-zinc-500 mt-3 max-w-xs">{note}</p>}
      {onRetry && <Button className="mt-5 h-11 rounded-xl px-6" onClick={onRetry}>Try again</Button>}
    </div>
  );
}
