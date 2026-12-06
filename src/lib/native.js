import { Capacitor, registerPlugin } from "@capacitor/core";
import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Preferences } from "@capacitor/preferences";
import { StatusBar, Style } from "@capacitor/status-bar";
import { SplashScreen } from "@capacitor/splash-screen";
import { SignInWithApple } from "@capacitor-community/apple-sign-in";
import { PushNotifications } from "@capacitor/push-notifications";
import { Haptics, NotificationType } from "@capacitor/haptics";
import { Share } from "@capacitor/share";
import { Filesystem, Directory, Encoding } from "@capacitor/filesystem";
import { AppTrackingTransparency } from "capacitor-plugin-app-tracking-transparency";
import { ScreenBrightness } from "@capacitor-community/screen-brightness";

// The one module that talks to Capacitor. Pages, hooks and the data layer
// import from here and never from @capacitor/* directly — the same rule that
// keeps Supabase behind src/api/data.js. Every export is safe to call on the
// web: it either falls back to the browser API or is a no-op.

export function isNative() {
  return Capacitor.isNativePlatform();
}

// Custom URL scheme the native app owns (Info.plist CFBundleURLSchemes).
// OAuth providers redirect here after sign-in; the browser sheet cannot land
// on capacitor://localhost, and universal links do not fire from redirects.
export const NATIVE_SCHEME = "doorman";
export const NATIVE_AUTH_CALLBACK = `${NATIVE_SCHEME}://auth/callback`;
export const NATIVE_OPEN_PREFIX = `${NATIVE_SCHEME}://open`;

// Build a doorman://open?to=<path> link that returns from a browser sheet
// (Stripe, Connect onboarding) to an in-app path.
export function nativeOpenLink(path) {
  return `${NATIVE_OPEN_PREFIX}?to=${encodeURIComponent(path || "/")}`;
}

// Supabase auth storage backed by Preferences (UserDefaults) rather than the
// WebView's localStorage, which iOS may evict under storage pressure.
export const authStorage = {
  async getItem(key) {
    const { value } = await Preferences.get({ key });
    return value ?? null;
  },
  async setItem(key, value) {
    await Preferences.set({ key, value });
  },
  async removeItem(key) {
    await Preferences.remove({ key });
  },
};

// --- In-app browser (SFSafariViewController) --------------------------------

export async function openInAppBrowser(url) {
  if (!isNative()) {
    window.location.href = url;
    return;
  }
  await Browser.open({ url, presentationStyle: "popover" });
}

export async function closeInAppBrowser() {
  if (!isNative()) return;
  try {
    await Browser.close();
  } catch {
    // Already closed (the user tapped Done) — nothing to do.
  }
}

// cb() fires when the sheet is dismissed, by us or by the user. Returns unsub.
export function onBrowserFinished(cb) {
  if (!isNative()) return () => {};
  const handle = Browser.addListener("browserFinished", () => cb());
  return () => { handle.then((h) => h.remove()); };
}

// --- App lifecycle / deep links --------------------------------------------

// cb(url) for every URL the OS hands the running app: custom scheme and
// universal links alike. Returns unsub.
export function onAppUrlOpen(cb) {
  if (!isNative()) return () => {};
  const handle = App.addListener("appUrlOpen", (e) => cb(e.url));
  return () => { handle.then((h) => h.remove()); };
}

// The URL that launched the app from cold, if any.
export async function getLaunchUrl() {
  if (!isNative()) return null;
  try {
    const res = await App.getLaunchUrl();
    return res?.url || null;
  } catch {
    return null;
  }
}

// cb(isActive) on foreground/background transitions. Returns unsub.
export function onAppStateChange(cb) {
  if (!isNative()) return () => {};
  const handle = App.addListener("appStateChange", (s) => cb(!!s.isActive));
  return () => { handle.then((h) => h.remove()); };
}

// --- Screen brightness (guest pass) ------------------------------------------

// The brightness to return to, read when the pass first raises it. null means
// we have not changed the screen.
let brightnessBefore = null;
// Calls run one after another so a quick open/close cannot restore before the
// raise has finished.
let brightnessQueue = Promise.resolve();

// Turn the screen to full brightness, like Apple Wallet does for a pass, so the
// door scanner reads the QR quickly. iOS app only: browsers have no brightness
// API. Old app builds have no plugin, so every failure is ignored.
export function raiseScreenBrightness() {
  if (!isNative()) return Promise.resolve();
  brightnessQueue = brightnessQueue.then(async () => {
    try {
      if (brightnessBefore === null) {
        const { brightness } = await ScreenBrightness.getBrightness();
        brightnessBefore = brightness;
      }
      await ScreenBrightness.setBrightness({ brightness: 1 });
    } catch {
      // No plugin in this build, or the call failed: leave the screen alone.
    }
  });
  return brightnessQueue;
}

// Put the screen back to what it was before raiseScreenBrightness().
export function restoreScreenBrightness() {
  if (!isNative()) return Promise.resolve();
  brightnessQueue = brightnessQueue.then(async () => {
    if (brightnessBefore === null) return;
    const before = brightnessBefore;
    brightnessBefore = null;
    try {
      await ScreenBrightness.setBrightness({ brightness: before });
    } catch {
      // Nothing to do.
    }
  });
  return brightnessQueue;
}

// --- Sign in with Apple -----------------------------------------------------

function randomNonce(bytes = 32) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Runs the native Apple sign-in sheet. Apple receives the SHA-256 of the
// nonce and embeds it in the identity token; Supabase must be handed the raw
// nonce to verify that binding. Apple only returns the name on the very first
// authorisation for this app, so callers treat it as optional.
export async function appleAuthorize() {
  if (!isNative()) throw new Error("Sign in with Apple is only available in the iOS app.");
  const rawNonce = randomNonce();
  const { response } = await SignInWithApple.authorize({
    clientId: "com.thedoorman.app",
    // Required by the plugin's options type; only used by its web/Android
    // flows, which this app does not ship.
    redirectURI: "https://thedoorman.app/auth/apple",
    scopes: "email name",
    nonce: await sha256Hex(rawNonce),
  });
  if (!response?.identityToken) throw new Error("Apple sign-in was cancelled.");
  return {
    identityToken: response.identityToken,
    rawNonce,
    givenName: response.givenName || "",
    familyName: response.familyName || "",
    email: response.email || "",
  };
}

// --- Push notifications (APNs) ---------------------------------------------

// "1.2.0 (14)" — stored with the device token so stale builds are visible.
export async function getAppVersion() {
  if (!isNative()) return null;
  try {
    const info = await App.getInfo();
    return `${info.version} (${info.build})`;
  } catch {
    return null;
  }
}

// The marketing version alone ("1.1"), for comparing against a minimum version.
export async function getAppMarketingVersion() {
  if (!isNative()) return null;
  try {
    const info = await App.getInfo();
    return info.version;
  } catch {
    return null;
  }
}

// 'granted' | 'denied' | 'prompt' | 'prompt-with-rationale'
export async function pushPermission() {
  if (!isNative()) return "denied";
  return (await PushNotifications.checkPermissions()).receive;
}

export async function requestPushPermission() {
  if (!isNative()) return "denied";
  return (await PushNotifications.requestPermissions()).receive;
}

// Listens for the answer to requestPushToken(): onToken(hexToken) when iOS
// gives a device token (also when the OS rotates it), onError(e) when it
// refuses. Resolves, once both listeners are in place, to a cleanup that
// removes them. Add the listeners first, then call requestPushToken(), so the
// answer is never missed.
export async function listenPushToken({ onToken, onError }) {
  if (!isNative()) return () => {};
  const a = await PushNotifications.addListener("registration", (t) => onToken(t.value));
  const b = await PushNotifications.addListener("registrationError", (e) => onError?.(e));
  return () => { a.remove(); b.remove(); };
}

// Asks iOS for the device token. Safe to call again: iOS answers each time.
export async function requestPushToken() {
  if (!isNative()) return;
  await PushNotifications.register();
}

// cb(url) when the user taps a notification; url is the in-app path the
// sender put at the top level of the payload. Returns unsub.
export function onPushTapped(cb) {
  if (!isNative()) return () => {};
  const handle = PushNotifications.addListener("pushNotificationActionPerformed", (a) => {
    const data = a?.notification?.data || {};
    cb(data.url ?? data.data?.url ?? null);
  });
  return () => { handle.then((h) => h.remove()); };
}

// cb(notification) when a push arrives while the app is in the foreground.
export function onPushReceived(cb) {
  if (!isNative()) return () => {};
  const handle = PushNotifications.addListener("pushNotificationReceived", (n) => cb(n));
  return () => { handle.then((h) => h.remove()); };
}

// --- App Tracking Transparency ----------------------------------------------

// Organiser Meta ads tracking counts as "tracking" under Apple's rules, so the
// app must ask (ATT) before it runs. Resolves true when tracking may run: on
// the web always, in the app only after the user taps Allow. iOS shows the
// prompt once per install; later calls return the stored answer.
let trackingAnswer = null;
export function trackingAllowed() {
  if (!isNative()) return Promise.resolve(true);
  if (!trackingAnswer) {
    trackingAnswer = (async () => {
      try {
        let { status } = await AppTrackingTransparency.getStatus();
        if (status === "notDetermined") ({ status } = await AppTrackingTransparency.requestPermission());
        return status === "authorized";
      } catch {
        return false;
      }
    })();
  }
  return trackingAnswer;
}

// --- Haptics / share ----------------------------------------------------------

export async function hapticSuccess() {
  if (!isNative()) { try { navigator.vibrate?.(30); } catch { /* unsupported */ } return; }
  try { await Haptics.notification({ type: NotificationType.Success }); } catch { /* unsupported */ }
}

export async function hapticError() {
  if (!isNative()) { try { navigator.vibrate?.([60, 40, 60]); } catch { /* unsupported */ } return; }
  try { await Haptics.notification({ type: NotificationType.Error }); } catch { /* unsupported */ }
}

// Native share sheet; on the web the Web Share API, else copy to clipboard.
// Resolves to 'shared' | 'copied' | 'failed'.
export async function shareUrl({ title, text = undefined, url }) {
  try {
    if (isNative()) {
      await Share.share({ title, text, url, dialogTitle: title });
      return "shared";
    }
    if (navigator.share) {
      await navigator.share({ title, text, url });
      return "shared";
    }
    await navigator.clipboard.writeText(url);
    return "copied";
  } catch {
    return "failed";
  }
}

// Hand the user a text file (CSV exports). On the web this is an ordinary
// download; a WKWebView ignores <a download>, so the native shell writes the
// file to the app's cache and opens the share sheet (Save to Files, AirDrop,
// Mail). Resolves to 'shared' | 'downloaded' | 'cancelled' | 'failed'.
export async function exportTextFile({ filename, text, mimeType = "text/plain" }) {
  if (!isNative()) {
    try {
      const blob = new Blob([text], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      return "downloaded";
    } catch {
      return "failed";
    }
  }
  let uri;
  try {
    ({ uri } = await Filesystem.writeFile({
      path: `exports/${filename}`,
      data: text,
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
      recursive: true,
    }));
  } catch {
    return "failed";
  }
  try {
    await Share.share({ title: filename, files: [uri], dialogTitle: filename });
    return "shared";
  } catch (e) {
    // The plugin rejects when the user dismisses the sheet.
    return /cancel/i.test(String(e?.message || e)) ? "cancelled" : "failed";
  }
}

// --- Apple Wallet -------------------------------------------------------------

// Local Swift plugin in the iOS project (ios/App/App/WalletPlugin.swift). App
// builds before it existed (1.0, 1.0.1) do not register it, so every caller
// feature-detects with canAddToAppleWallet() first.
const WALLET_PLUGIN = "DoorManWallet";
const DoorManWallet = registerPlugin(WALLET_PLUGIN);

// Apple device on the web: iPhone/iPad (every iOS browser is WebKit, and
// iPadOS reports a Mac UA with touch) or Safari on a Mac.
function isAppleWeb() {
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return true;
  return /Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome|Chromium|CriOS|FxiOS|Firefox|Edg\//.test(ua);
}

// Whether this device can take a .pkpass: the native app only when its build
// has the Wallet plugin, the web only on Apple platforms.
export function canAddToAppleWallet() {
  if (isNative()) return Capacitor.isPluginAvailable(WALLET_PLUGIN);
  return isAppleWeb();
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// Whether the Wallet flow takes the pass bytes (the app's plugin) or a signed
// HTTPS link (the web).
export function walletUsesPassBytes() {
  return isNative();
}

// Web: navigate to a signed walletPass link. The response has the type
// application/vnd.apple.pkpass, so Safari shows the add-pass sheet. iOS Safari
// does not do this for a blob: URL, so the web must not use the Blob path.
export function openAppleWalletPassLink(url) {
  window.location.href = url;
}

// Show the system "Add to Apple Wallet" sheet for a .pkpass Blob. In the app,
// WKWebView cannot open a pass download, so the plugin presents
// PKAddPassesViewController. The web uses openAppleWalletPassLink instead; the
// blob: fallback below is kept only as a last resort.
// Resolves to 'presented' | 'opened'.
export async function addPassToAppleWallet(blob) {
  if (isNative()) {
    const data = await blobToBase64(blob);
    await DoorManWallet.addPass({ data });
    return "presented";
  }
  const url = URL.createObjectURL(blob);
  window.location.assign(url);
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return "opened";
}

// --- Shell chrome -----------------------------------------------------------

export async function hideSplash() {
  if (!isNative()) return;
  try { await SplashScreen.hide({ fadeOutDuration: 200 }); } catch { /* ignore */ }
}

// Called once before the first render (main.jsx). Marks the document so CSS
// can pad for the status bar (html.native) and sets light status-bar text on
// the app's black background.
export async function initNativeShell() {
  if (!isNative()) return;
  document.documentElement.classList.add("native");
  trackScreenHeight();
  try {
    await StatusBar.setStyle({ style: Style.Dark });
    await StatusBar.setOverlaysWebView({ overlay: true });
  } catch { /* status bar plugin unavailable */ }
}

// The Keyboard plugin (resize: "native") shrinks the WebView only after the
// keyboard has finished sliding up. Full-screen centred pages (.screen-fill)
// would then re-centre with a visible jump. --app-h keeps the height without
// the keyboard, so those pages stay still; the focused field scrolls into view
// only when the keyboard would cover it.
function trackScreenHeight() {
  const root = document.documentElement;
  let keyboardOpen = false;
  const save = () => {
    if (!keyboardOpen) root.style.setProperty("--app-h", `${window.innerHeight}px`);
  };
  save();
  window.addEventListener("resize", save);
  window.addEventListener("keyboardWillShow", () => { keyboardOpen = true; });
  window.addEventListener("keyboardDidShow", () => {
    document.activeElement?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  });
  window.addEventListener("keyboardWillHide", () => { keyboardOpen = false; });
}
