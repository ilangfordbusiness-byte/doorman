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
// app. A link that is off, ended or wrong gets a plain full-screen message.
export default function DoorLinkScanner() {
  const [token] = useState(getDoorLinkToken);
  // null while loading; then the server's answer ({ state, … }).
  const [info, setInfo] = useState(null);
  const [offline, setOffline] = useState(false);

  const load = useCallback(() => {
    if (!token) return;
    setOffline(false);
    api.doorLinks.info(token).then(setInfo).catch(() => setOffline(true));
  }, [token]);

  useEffect(() => {
    load();
  }, [load]);

  if (!token) {
    return (
      <Message
        title="Open your scanner link"
        text="This page opens from the scanner link the host sent you. Open that link again, or ask the host for a new one."
      />
    );
  }
  if (offline) {
    return (
      <Message title="No connection" text="The scanner could not reach DoorMan. Check your signal and try again.">
        <Button className="mt-5 h-11 rounded-xl px-6" onClick={load}>Try again</Button>
      </Message>
    );
  }
  if (!info) {
    return (
      <div className="scanner-screen bg-black flex items-center justify-center">
        <div className="w-8 h-8 border-4 border-white/20 border-t-white rounded-full animate-spin" />
      </div>
    );
  }
  if (info.state !== "ok") {
    return <Message title="This scanner link does not work" text={info.error || "Ask the host for a new link."} />;
  }
  return (
    <DoormanScanner
      doorLink={{
        token,
        eventTitle: info.event_title,
        label: info.label,
        // validateQR refused the link in the middle of the night (turned off,
        // or the event ended): replace the scanner with the message.
        onDead: (refused) => setInfo({ state: refused.link_state, error: refused.error }),
      }}
    />
  );
}

function Message({ title, text, children = null }) {
  return (
    <div className="scanner-screen bg-black text-white flex flex-col items-center justify-center px-8 text-center">
      <span className="w-14 h-14 rounded-2xl bg-white/10 grid place-items-center mb-5">
        <ScanLine className="w-7 h-7 text-zinc-300" />
      </span>
      <h1 className="font-heading font-bold text-xl">{title}</h1>
      <p className="text-sm text-zinc-400 mt-2 max-w-xs">{text}</p>
      {children}
    </div>
  );
}
