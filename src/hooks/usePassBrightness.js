import { useEffect } from "react";
import { onAppStateChange, raiseScreenBrightness, restoreScreenBrightness } from "@/lib/native";

// Full screen brightness while a QR pass is on screen (iOS app only; a no-op
// on the web). The screen goes back to its earlier level when the QR leaves
// the screen, when the page closes, and when the app goes to the background:
// iOS keeps an app's brightness after the app is left, until the phone locks.
export function usePassBrightness(active) {
  useEffect(() => {
    if (!active) return undefined;
    raiseScreenBrightness();
    const stop = onAppStateChange((isActive) => {
      if (isActive) raiseScreenBrightness();
      else restoreScreenBrightness();
    });
    return () => {
      stop();
      restoreScreenBrightness();
    };
  }, [active]);
}
