import { useLayoutEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { X } from "lucide-react";
import { isNative } from "@/lib/native";
import { APP_STORE_URL } from "@/lib/appStore";

// "Get the app" bar at the top of the mobile website. The app is iOS-only, so
// the bar shows only in a browser on an iPhone or iPad, never on Android or
// desktop and never in the app itself. Closing it hides it for DISMISS_DAYS on
// this device (localStorage).
//
// The bar sits in the normal page flow above everything else and scrolls away
// with the page, so sticky page headers and the fixed bottom nav are not
// moved. Full-screen fixed pages (sign-in, onboarding) start below it: the bar
// publishes its height as --get-app-banner-h and index.css offsets
// .screen-scroll by that amount.

const DISMISS_KEY = "doorman.getAppBanner.dismissedAt";
const DISMISS_DAYS = 14;
const DISMISS_MS = DISMISS_DAYS * 24 * 60 * 60 * 1000;

// Pages where the bar would get in the way: the door scanner, the guest pass,
// checkout, and the pages that auth and email links open.
const HIDDEN_ON = [
  /^\/scanner(\/|$)/,
  /^\/scan(\/|$)/, // door scanner link: the person has no account and needs no app
  /^\/pass\//,
  /^\/event\/[^/]+\/checkout(\/|$)/,
  /^\/auth\/confirm(\/|$)/,
  /^\/reset-password(\/|$)/,
  /^\/unsubscribe(\/|$)/,
  /^\/native\/return(\/|$)/,
];

function isIosBrowser() {
  if (typeof navigator === "undefined") return false;
  if (/iPhone|iPad|iPod/.test(navigator.userAgent)) return true;
  // iPadOS Safari asks for the desktop site by default and reports as a Mac;
  // a real Mac has no touch screen.
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

function recentlyDismissed() {
  try {
    const at = Number(window.localStorage.getItem(DISMISS_KEY));
    return at > 0 && Date.now() - at < DISMISS_MS;
  } catch {
    return false; // storage blocked (private mode): show the bar
  }
}

export default function GetAppBanner() {
  const { pathname } = useLocation();
  const [eligible] = useState(() => !isNative() && isIosBrowser());
  const [dismissed, setDismissed] = useState(recentlyDismissed);
  const ref = useRef(null);

  const show = eligible && !dismissed && !HIDDEN_ON.some((re) => re.test(pathname));

  // Publish the height for full-screen fixed pages (see index.css).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!show || !el) return undefined;
    const root = document.documentElement;
    const publish = () => root.style.setProperty("--get-app-banner-h", `${el.offsetHeight}px`);
    publish();
    root.classList.add("has-get-app-banner");
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(publish);
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      root.classList.remove("has-get-app-banner");
      root.style.removeProperty("--get-app-banner-h");
    };
  }, [show]);

  if (!show) return null;

  const dismiss = () => {
    try {
      window.localStorage.setItem(DISMISS_KEY, String(Date.now()));
    } catch { /* storage blocked: hidden until the next page load */ }
    setDismissed(true);
  };

  return (
    <div
      ref={ref}
      role="region"
      aria-label="Get the DoorMan app"
      className="relative z-30 flex items-center gap-2 pb-2 bg-card border-b border-border"
      style={{
        paddingTop: "max(0.5rem, env(safe-area-inset-top))",
        paddingLeft: "max(0.75rem, env(safe-area-inset-left))",
        paddingRight: "max(0.25rem, env(safe-area-inset-right))",
      }}
    >
      <img src="/logo-256.png" alt="" className="w-8 h-8 object-contain shrink-0" />
      <p className="flex-1 min-w-0 truncate text-sm font-semibold text-foreground">
        DoorMan app
      </p>
      <a
        href={APP_STORE_URL}
        className="shrink-0 rounded-full bg-primary px-3.5 py-1.5 text-xs font-semibold text-primary-foreground"
      >
        Get the app
      </a>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Close"
        className="shrink-0 w-9 h-9 flex items-center justify-center rounded-full text-muted-foreground hover:text-foreground"
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}
