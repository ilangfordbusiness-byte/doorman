import { useEffect, useState } from "react";
import { isNative } from "@/lib/native";
import { getPushStatus } from "@/lib/pushToken";
import { describePushStatus } from "@/lib/pushRegistrar";

// iOS app only: the last step of push registration on this phone, in small
// print at the foot of the Profile page. It is there for support: it shows
// whether this phone gave its device token to the server, and if not, why.
// Renders nothing on the web.
export default function PushStatusLine() {
  const [line, setLine] = useState(null);

  useEffect(() => {
    if (!isNative()) return undefined;
    const read = () => setLine(describePushStatus(getPushStatus()));
    read();
    // Registration finishes a moment after the page opens, and runs again
    // when the app comes back to the foreground.
    const timer = setInterval(read, 3000);
    return () => clearInterval(timer);
  }, []);

  if (!line) return null;
  return (
    <p className="mt-2 text-[10px] text-muted-foreground/40 break-all select-text" data-testid="push-status">
      {line}
    </p>
  );
}
