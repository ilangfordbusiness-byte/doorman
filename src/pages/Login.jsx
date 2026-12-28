import { useState, useEffect } from "react";
import { useLocation } from "react-router-dom";
import { api } from "@/api/data";
import { isNative } from "@/lib/native";
import { peekLoginNextPath, takeLoginNextPath } from "@/lib/loginNext";
import { ChevronLeft, Lock, Mail, ScanLine, Send, Users } from "lucide-react";
import PhoneInput from "@/components/PhoneInput";
import FloatField from "@/components/FloatField";
import InstagramField from "@/components/InstagramField";
import GoogleIcon from "@/components/GoogleIcon";

// Where to land after signing in, as a full in-app URL (see lib/loginNext).
function peekLoginNext() {
  const path = peekLoginNextPath();
  return path ? new URL(path, window.location.origin).href : null;
}

function takeLoginNext() {
  const path = takeLoginNextPath();
  return path ? new URL(path, window.location.origin).href : null;
}

// After an OAuth round-trip, a failure comes back in the redirect URL — in the
// hash for the implicit flow, the query string for PKCE (the iOS app also
// navigates here with ?error= when its callback fails). Turn it into a
// friendly message and strip it from the URL so a refresh doesn't resurface it.
function readOAuthError() {
  try {
    const hash = (window.location.hash || "").replace(/^#/, "");
    const raw = hash.includes("error") ? hash : window.location.search;
    const params = new URLSearchParams(raw);
    if (!params.get("error")) return "";
    const desc = (params.get("error_description") || "").replace(/\+/g, " ");
    // Drop the error params (hash or query) so a refresh doesn't resurface it.
    window.history.replaceState(null, "", window.location.pathname);
    return desc || "Sign-in failed. Please try again.";
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Look. Sizes are px so the screen matches its design whatever the root font
// size (html is 17px here).
// ---------------------------------------------------------------------------
const MUTED = "text-[hsl(240_8%_55%)]";
const CARD_GLASS =
  "bg-[hsl(240_15%_8%/0.74)] backdrop-blur-[14px] border border-white/[0.12] shadow-[0_20px_40px_-12px_rgb(0_0_0/0.7)]";
const BTN = "w-full h-[54px] rounded-2xl font-semibold text-[16px] flex items-center justify-center gap-2.5 transition-transform active:scale-[0.98] disabled:opacity-60 disabled:active:scale-100";
const BTN_MAIN = `${BTN} text-white bg-[linear-gradient(135deg,hsl(270_90%_65%),hsl(295_85%_60%))] shadow-[0_0_0_1px_hsl(270_90%_75%/0.3),0_10px_30px_-8px_hsl(270_90%_60%/0.7)] animate-cta-glow motion-reduce:animate-none`;
const BTN_DARK = `${BTN} bg-secondary border border-[hsl(240_10%_16%)]`;
// The glows' clip box: as wide as the window and centred on the column. On a
// computer it is pinned to the window instead: the column is off-centre there,
// and a box wider than the window would let a focused field scroll the page
// sideways. GLOW_BOX then puts the glows over the form half.
const GLOW_CLIP = "pointer-events-none absolute inset-y-0 left-1/2 w-screen -translate-x-1/2 overflow-hidden lg:fixed lg:inset-0 lg:w-auto lg:translate-x-0";
const GLOW_BOX = "relative mx-auto max-w-[430px] h-full lg:mx-0 lg:ml-[60%]";
const GRADIENT_TEXT = "bg-[linear-gradient(90deg,#c4a1ff,hsl(270_90%_65%)_40%,hsl(320_90%_62%))] bg-clip-text text-transparent";

// Poster wall on the welcome screen: covers of DoorMan events (past ones too,
// on purpose, so it never runs empty), copied small into public/welcome so the
// first screen loads at once and works offline. Between them, plain gradient
// posters with no names or dates.
const COVERS = [
  "/welcome/clapham-grand.jpg",
  "/welcome/ignight-masquerade.jpg",
  "/welcome/all-ears.jpg",
  "/welcome/refreshers.jpg",
  "/welcome/annex-accelerate.jpg",
  "/welcome/ignight-studio54.jpg",
];
const GRADIENTS = [
  "radial-gradient(circle at 30% 20%, #ff5fd2, #6d28d9 60%, #1e1036)",
  "linear-gradient(160deg, #0ea5e9, #1e1b4b 70%)",
  "radial-gradient(circle at 70% 30%, #f59e0b, #b91c1c 55%, #1c0a0a)",
  "linear-gradient(200deg, #22d3ee, #7c3aed 60%, #0b0618)",
  "radial-gradient(circle at 50% 80%, #a3e635, #065f46 60%, #04130d)",
  "conic-gradient(from 200deg at 60% 40%, #f472b6, #8b5cf6, #38bdf8, #f472b6)",
];

function PosterRow({ order, gradientOffset, className, big = false }) {
  // A cover, then a gradient, for each cover in `order`; the whole run twice so
  // the -50% scroll loops without a seam.
  const one = order.flatMap((c, j) => [
    { key: `c${c}`, image: `url(${COVERS[c]})` },
    { key: `g${j}`, image: GRADIENTS[(j + gradientOffset) % GRADIENTS.length] },
  ]);
  return (
    <div className={`flex gap-3 w-max will-change-transform motion-reduce:animate-none ${className}`}>
      {[0, 1].flatMap((copy) =>
        one.map((p) => (
          <div
            key={`${copy}-${p.key}`}
            className={`relative ${big ? "w-[176px] h-[232px] rounded-[22px]" : "w-[120px] h-[160px] rounded-2xl"} shrink-0 overflow-hidden border border-white/[0.08] bg-cover bg-center bg-secondary after:absolute after:inset-0 after:bg-[linear-gradient(180deg,transparent_50%,rgb(0_0_0/0.55))]`}
            style={{ backgroundImage: p.image }}
          />
        )),
      )}
    </div>
  );
}

// Two example cards that show the social side of DoorMan, floating over the
// posters. Illustrations, not data.
function FriendsGoingCard() {
  return (
    <div className={`flex items-center gap-[11px] px-[13px] py-[11px] rounded-[18px] ${CARD_GLASS} animate-float motion-reduce:animate-none`}>
      <div className="flex">
        {[
          ["JS", "from-[#f472b6] to-[#a855f7]"],
          ["MK", "from-[#38bdf8] to-[#6366f1]"],
          ["AL", "from-[#fbbf24] to-[#f43f5e]"],
        ].map(([t, g], i) => (
          <span key={t} className={`w-[30px] h-[30px] rounded-full grid place-items-center font-heading font-bold text-[11px] text-white bg-gradient-to-br ${g} border-2 border-[hsl(240_15%_8%)] ${i ? "-ml-[9px]" : ""}`}>
            {t}
          </span>
        ))}
        <span className={`w-[30px] h-[30px] -ml-[9px] rounded-full grid place-items-center font-heading font-bold text-[10.5px] bg-secondary ${MUTED} border-2 border-[hsl(240_15%_8%)]`}>+9</span>
      </div>
      <div className="text-left">
        <p className="text-[14px] font-semibold leading-tight text-foreground">12 friends going</p>
        <p className={`text-[12px] ${MUTED}`}>Clapham Grand · Saturday</p>
      </div>
    </div>
  );
}

function TicketSentCard() {
  return (
    <div className={`flex items-center gap-[11px] px-[13px] py-[11px] rounded-[18px] ${CARD_GLASS} animate-float [animation-duration:4.6s] [animation-delay:-1.5s] motion-reduce:animate-none`}>
      <div className="w-[38px] h-[38px] rounded-[10px] bg-white grid place-items-center shrink-0">
        <QrGlyph size={22} />
      </div>
      <div className="text-left">
        <p className="text-[11.5px] font-semibold text-[#f0abfc] mb-px">🎟 Sam sent you a ticket</p>
        <p className="text-[14px] font-semibold leading-tight text-foreground">Re-freshers White Party</p>
        <p className={`text-[12px] ${MUTED}`}>Tap to add to your passes</p>
      </div>
    </div>
  );
}

// Computer (lg and wider): the left half of every sign-in screen. The poster
// wall of the phone's welcome screen, grown to fill the height, with the two
// cards floating over it. The form sits in the right half (LG_COLUMN).
function DesktopWall({ cards = true }) {
  return (
    <div className="hidden lg:block fixed inset-y-0 left-0 w-[58%] overflow-hidden" aria-hidden="true">
      {/* Masked, not painted over: the posters fade to see-through towards the
          form, so the glows behind the form carry on across with no seam. */}
      <div className="absolute -left-40 -right-40 top-1/2 -translate-y-1/2 -rotate-[8deg] flex flex-col gap-4 [-webkit-mask-image:linear-gradient(90deg,#000_45%,transparent_78%)] [mask-image:linear-gradient(90deg,#000_45%,transparent_78%)]">
        <PosterRow big order={[0, 1, 2, 3, 4, 5]} gradientOffset={0} className="animate-marquee" />
        <PosterRow big order={[4, 5, 3, 0, 2, 1]} gradientOffset={3} className="animate-marquee-reverse" />
        <PosterRow big order={[2, 0, 5, 1, 3, 4]} gradientOffset={1} className="animate-marquee [animation-duration:52s]" />
        <PosterRow big order={[3, 4, 1, 5, 0, 2]} gradientOffset={4} className="animate-marquee-reverse [animation-duration:44s]" />
        <PosterRow big order={[1, 3, 0, 4, 5, 2]} gradientOffset={2} className="animate-marquee [animation-duration:40s]" />
      </div>
      {/* Darken towards the form, the top and the bottom, so the posters sink
          into the page instead of stopping at a line. */}
      <div className="absolute inset-0 bg-[linear-gradient(90deg,rgb(5_5_8/0.1)_0%,rgb(5_5_8/0.3)_60%,transparent_100%)]" />
      <div className="absolute inset-0 bg-[linear-gradient(180deg,rgb(5_5_8/0.85)_0%,transparent_22%,transparent_70%,rgb(5_5_8/0.9)_100%)]" />
      <div className="absolute w-[620px] h-[620px] -top-[220px] -left-[200px] rounded-full bg-[radial-gradient(circle,hsl(270_90%_65%/0.4),transparent_65%)] animate-blob motion-reduce:animate-none" />
      <div className="absolute w-[560px] h-[560px] -bottom-[200px] right-[5%] rounded-full bg-[radial-gradient(circle,hsl(320_90%_62%/0.28),transparent_65%)] animate-blob-reverse motion-reduce:animate-none" />

      <div className="absolute top-0 inset-x-0 flex items-center gap-3 px-12 py-10">
        <img src="/logo-256.png" alt="" className="w-[52px] h-[52px] object-contain drop-shadow-[0_2px_12px_rgb(0_0_0/0.6)]" />
        <span className="font-heading font-bold text-[34px] tracking-[-0.02em] text-foreground [text-shadow:0_2px_14px_rgb(0_0_0/0.6)]">DoorMan</span>
      </div>
      {cards && (
        <>
          <div className="absolute top-[30%] left-[11%] -rotate-3 scale-[1.3] origin-top-left"><FriendsGoingCard /></div>
          <div className="absolute bottom-[22%] right-[22%] rotate-[2.5deg] scale-[1.3] origin-bottom-right"><TicketSentCard /></div>
        </>
      )}
    </div>
  );
}

// The form column. Phone: the whole screen, 430 px at most. Computer: the
// right half, the form centred in it at the same width.
const COLUMN = "screen-fill relative w-full max-w-[430px] mx-auto flex flex-col lg:max-w-none lg:w-auto lg:ml-[52%] lg:mr-0 lg:justify-center";
const LG_FORM = "lg:w-full lg:max-w-[430px] lg:mx-auto lg:flex-none lg:py-12";

function QrGlyph({ size }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="#000" strokeWidth="2" aria-hidden="true">
      <rect x="3" y="3" width="7" height="7" />
      <rect x="14" y="3" width="7" height="7" />
      <rect x="3" y="14" width="7" height="7" />
      <path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h4v-3" />
    </svg>
  );
}

function AppleIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 814 1000" aria-hidden="true" fill="currentColor">
      <path d="M788.1 340.9c-5.8 4.5-108.2 62.2-108.2 190.5 0 148.4 130.3 200.9 134.2 202.2-.6 3.2-20.7 71.9-68.7 141.9-42.8 61.6-87.5 123.1-155.5 123.1s-85.5-39.5-164-39.5c-76.5 0-103.7 40.8-165.9 40.8s-105.6-57-155.5-127C46.7 790.7 0 663 0 541.8c0-194.4 126.4-297.5 250.8-297.5 66.1 0 121.2 43.4 162.7 43.4 39.5 0 101.1-46 176.3-46 28.5 0 130.9 2.6 198.3 99.2zm-234-181.5c31.1-36.9 53.1-88.1 53.1-139.3 0-7.1-.6-14.3-1.9-20.1-50.6 1.9-110.8 33.7-147.1 75.8-28.5 32.4-55.1 83.6-55.1 135.5 0 7.8 1.3 15.6 1.9 18.1 3.2.6 8.4 1.3 13.6 1.3 45.4 0 102.5-30.4 135.5-71.3z" />
    </svg>
  );
}

// The guest pass at the top of sign-up, filled in as the person types.
function PassPreview({ firstName, lastName, instagram }) {
  const name = `${firstName.trim()} ${lastName.trim()}`.trim();
  const initials = `${firstName.trim()[0] || ""}${lastName.trim()[0] || ""}`.toUpperCase();
  const handle = instagram.trim().replace(/^@/, "");
  return (
    <div className="rounded-[22px] p-px mb-[22px] bg-[linear-gradient(135deg,hsl(270_90%_70%),hsl(320_90%_62%)_50%,hsl(200_90%_60%))]" aria-hidden="true">
      <div className="relative overflow-hidden rounded-[21px] p-4 flex items-center gap-3.5 bg-[radial-gradient(120%_140%_at_0%_0%,hsl(270_60%_18%),hsl(240_20%_6%)_60%)]">
        <div className="absolute w-[140px] h-[140px] -right-10 -top-[60px] rounded-full bg-[radial-gradient(circle,hsl(320_90%_60%/0.3),transparent_70%)]" />
        <div className="w-[58px] h-[58px] rounded-full shrink-0 grid place-items-center font-heading font-bold text-[22px] text-white bg-[linear-gradient(135deg,hsl(270_90%_65%),hsl(320_90%_62%))]">
          {initials || "?"}
        </div>
        <div className="relative min-w-0 text-left">
          <p className="font-heading font-semibold text-[10.5px] tracking-[0.16em] text-[#c4a1ff]">GUEST PASS</p>
          <p className={`font-heading font-bold text-[20px] leading-tight tracking-[-0.02em] mt-0.5 truncate ${name ? "text-foreground" : "text-[hsl(240_8%_40%)]"}`}>
            {name || "Your name"}
          </p>
          <p className={`text-[13px] mt-0.5 truncate ${handle ? MUTED : "text-[hsl(240_8%_40%)]"}`}>@{handle || "yourhandle"}</p>
        </div>
        <div className="relative ml-auto w-[52px] h-[52px] rounded-[10px] bg-white grid place-items-center shrink-0">
          <QrGlyph size={34} />
        </div>
      </div>
    </div>
  );
}

function BackButton({ onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Back"
      className="w-10 h-10 rounded-xl bg-secondary border border-[hsl(240_10%_16%)] grid place-items-center shrink-0 text-foreground"
    >
      <ChevronLeft className="w-[18px] h-[18px]" strokeWidth={2.4} />
    </button>
  );
}

const FEATURES = [
  { Icon: Users, title: "See who's going", text: "Spot your friends on every guestlist." },
  { Icon: Send, title: "Send tickets to friends", text: "Buy for a mate, send it at the click of a button." },
  { Icon: ScanLine, title: "Straight through the door", text: "Add your QR pass to Apple Wallet for a smooth entrance." },
];

// Sign-in screen, rendered by the app shell whenever there is no session.
// Not a route — views are local state: root (welcome: sign-up first, Apple /
// Google, email sign-in), signin, signup (two steps: name, email and password;
// then phone and Instagram), check-email (confirmation pending), forgot,
// forgot-sent.
export default function Login() {
  const [view, setView] = useState("root");
  const [step, setStep] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [phone, setPhone] = useState("");
  const [instagram, setInstagram] = useState("");
  const { search } = useLocation();
  const native = isNative();

  // Surface an OAuth failure carried back in the redirect URL on the entry
  // screen. Keyed on the router search so an error the iOS app navigates in
  // while this screen is already mounted shows too.
  useEffect(() => {
    const msg = readOAuthError();
    if (msg) setError(msg);
  }, [search]);

  async function withBusy(fn) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (e) {
      setError(e.message || "Something went wrong");
      setBusy(false);
    }
  }

  function go(next) {
    setView(next);
    if (next === "signup") setStep(1);
    setShowPassword(false);
    setError("");
    setNotice("");
    setBusy(false);
  }

  function goStep(next) {
    setStep(next);
    setError("");
    setNotice("");
  }

  function signInWithGoogle() {
    withBusy(async () => {
      await api.auth.signInWithGoogle(peekLoginNext() || window.location.href);
      // In the app the Google sheet can be closed without signing in.
      if (isNative()) setBusy(false);
    });
  }

  function signInWithApple() {
    withBusy(async () => {
      await api.auth.signInWithApple();
      // Same landing page as the email and Google sign-ins.
      const next = takeLoginNext();
      if (next) window.location.assign(next);
    });
  }

  const messages = (
    <>
      {notice && <p className="mt-4 text-sm text-emerald-400 text-center" role="status">{notice}</p>}
      {error && <p className="mt-4 text-sm text-red-500 text-center" role="alert">{error}</p>}
    </>
  );

  // Required in the app (App Store rules for apps where people post content).
  const legal = (
    <p className="text-center text-[11.5px] leading-normal text-[hsl(240_8%_42%)]">
      By continuing, you agree to the{" "}
      <a href="/terms" className={`${MUTED} underline underline-offset-2`}>Terms of Use</a>
      {" "}and{" "}
      <a href="/privacy" className={`${MUTED} underline underline-offset-2`}>Privacy Policy</a>.
      {" "}DoorMan has no tolerance for objectionable content or abusive users.
    </p>
  );

  const copyright = (
    <p className="mt-3 text-center text-[11px] text-[hsl(240_8%_36%)]">
      © {new Date().getFullYear()} Doorman LTD
    </p>
  );

  const passwordToggle = (
    <button
      type="button"
      onClick={() => setShowPassword((s) => !s)}
      className={`absolute right-3 top-1/2 -translate-y-1/2 px-1 py-2 text-[13px] font-semibold ${MUTED}`}
      aria-label={showPassword ? "Hide password" : "Show password"}
    >
      {showPassword ? "Hide" : "Show"}
    </button>
  );

  // ----------------------------------------------------------------- welcome
  if (view === "root") {
    return (
      <div className="fixed inset-0 overflow-y-auto overflow-x-hidden bg-background screen-scroll">
        <DesktopWall />
        <div className={COLUMN}>
          {/* Glows: plain radial gradients (cheaper than a CSS blur on phones).
              Placed around the column but clipped to the window, not the
              column: on a laptop the column is narrower than the window and a
              glow cut at its edge shows as a straight line. */}
          <div className={GLOW_CLIP} aria-hidden="true">
            <div className={GLOW_BOX}>
              <div className="absolute w-[420px] h-[420px] -top-[130px] -left-[170px] rounded-full bg-[radial-gradient(circle,hsl(270_90%_65%/0.5),transparent_65%)] animate-blob motion-reduce:animate-none" />
              <div className="absolute w-[380px] h-[380px] top-[70px] -right-[190px] rounded-full bg-[radial-gradient(circle,hsl(320_90%_62%/0.32),transparent_65%)] animate-blob-reverse motion-reduce:animate-none" />
            </div>
          </div>

          <div className="relative h-[285px] shrink-0 overflow-hidden lg:hidden">
            {/* Wider than a phone, the column has edges: the posters fade out
                into them (a mask, so the glows behind still show). */}
            <div className="absolute inset-0 sm:[-webkit-mask-image:linear-gradient(90deg,transparent,#000_80px,#000_calc(100%_-_80px),transparent)] sm:[mask-image:linear-gradient(90deg,transparent,#000_80px,#000_calc(100%_-_80px),transparent)]">
            <div
              className="absolute -top-10 -left-20 -right-20 bottom-0 -rotate-[8deg] flex flex-col gap-3 pt-[30px] [-webkit-mask-image:linear-gradient(180deg,#000_45%,transparent_92%)] [mask-image:linear-gradient(180deg,#000_45%,transparent_92%)]"
              aria-hidden="true"
            >
              <PosterRow order={[0, 1, 2, 3, 4, 5]} gradientOffset={0} className="animate-marquee" />
              <PosterRow order={[4, 5, 3, 0, 2, 1]} gradientOffset={3} className="animate-marquee-reverse" />
            </div>
            </div>
            <div className="absolute inset-0 bg-[linear-gradient(180deg,rgb(5_5_8/0.9)_0%,rgb(5_5_8/0.55)_14%,rgb(5_5_8/0)_30%)]" aria-hidden="true" />

            <div className="absolute top-0 inset-x-0 z-[3] flex items-center gap-2.5 px-5 py-4">
              <img src="/logo-256.png" alt="" className="w-[46px] h-[46px] object-contain drop-shadow-[0_2px_8px_rgb(0_0_0/0.6)]" />
              <span className="font-heading font-bold text-[30px] tracking-[-0.02em] text-foreground [text-shadow:0_2px_12px_rgb(0_0_0/0.6)]">DoorMan</span>
            </div>

            {/* Two example cards that show the social side. Illustrations, not data. */}
            <div className="absolute z-[3] top-[88px] left-[18px] -rotate-3" aria-hidden="true">
              <FriendsGoingCard />
            </div>
            <div className="absolute z-[3] bottom-3 right-4 rotate-[2.5deg]" aria-hidden="true">
              <TicketSentCard />
            </div>
          </div>

          <div className={`relative z-[2] flex flex-col flex-1 px-6 pt-1 pb-5 ${LG_FORM}`}>
            <h1 className="font-heading font-bold text-[32px] leading-[1.02] tracking-[-0.035em] text-foreground lg:text-[48px] lg:leading-[1]">
              Your social scene.
              <br />
              <span className={GRADIENT_TEXT}>All in one place.</span>
            </h1>
            <p className={`text-[15px] leading-[1.45] mt-2 mb-3.5 lg:text-[17px] lg:mt-4 lg:mb-6 ${MUTED}`}>
              Social ticketing, done properly. Everything you need to know in one place, so you never miss out again.
            </p>
            <ul className="flex flex-col gap-2 mb-4 lg:gap-3.5 lg:mb-7">
              {FEATURES.map(({ Icon, title, text }) => (
                <li key={title} className="flex items-center gap-3">
                  <span className="w-[34px] h-[34px] rounded-xl grid place-items-center shrink-0 bg-[hsl(270_90%_65%/0.12)] border border-[hsl(270_90%_65%/0.22)] text-[#c4a1ff]">
                    <Icon className="w-[18px] h-[18px]" strokeWidth={2.2} />
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[14px] font-semibold text-foreground">{title}</span>
                    <span className={`block text-[12.5px] leading-[1.3] ${MUTED}`}>{text}</span>
                  </span>
                </li>
              ))}
            </ul>

            <button type="button" disabled={busy} onClick={() => go("signup")} className={BTN_MAIN}>
              Create your free account
            </button>
            <div className={`flex items-center gap-3 my-[11px] text-[12px] uppercase tracking-[0.08em] ${MUTED} before:flex-1 before:h-px before:bg-[hsl(240_10%_16%)] after:flex-1 after:h-px after:bg-[hsl(240_10%_16%)]`}>
              or continue with
            </div>
            <div className="flex gap-2.5">
              {native && (
                <button type="button" disabled={busy} onClick={signInWithApple} className={`${BTN} bg-white text-black`}>
                  <AppleIcon />
                  Apple
                </button>
              )}
              <button type="button" disabled={busy} onClick={signInWithGoogle} className={BTN_DARK}>
                <GoogleIcon />
                Google
              </button>
            </div>
            <p className={`text-center mt-3.5 text-[15px] ${MUTED}`}>
              Already have an account?{" "}
              <button type="button" onClick={() => go("signin")} className="font-semibold text-foreground">
                Sign in
              </button>
            </p>
            {messages}
            <div className="mt-auto pt-5 lg:pt-8">
              {legal}
              {copyright}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ------------------------------------------------------- the other screens
  const backTo = view === "signup" ? (step === 2 ? () => goStep(1) : () => go("root"))
    : view === "forgot" ? () => go("signin")
    : () => go("root");

  return (
    <div className="fixed inset-0 overflow-y-auto overflow-x-hidden bg-background screen-scroll">
      <DesktopWall cards={false} />
      <div className={COLUMN}>
        <div className={GLOW_CLIP} aria-hidden="true">
          <div className={GLOW_BOX}>
            <div className="absolute w-[420px] h-[420px] -top-[130px] -left-[170px] rounded-full bg-[radial-gradient(circle,hsl(270_90%_65%/0.3),transparent_65%)] animate-blob motion-reduce:animate-none" />
          </div>
        </div>

        <div className={`relative z-[2] flex flex-col flex-1 px-[22px] pt-4 pb-7 ${LG_FORM}`}>
          {view !== "check-email" && view !== "forgot-sent" && (
            <div className="flex items-center gap-3.5 mb-[18px]">
              <BackButton onClick={backTo} />
              {view === "signup" && (
                <>
                  <div className="flex-1 flex gap-1.5" aria-hidden="true">
                    {[1, 2].map((n) => (
                      <span key={n} className={`flex-1 h-[5px] rounded-full ${step >= n ? "bg-[linear-gradient(90deg,hsl(270_90%_65%),hsl(320_90%_62%))]" : "bg-secondary"}`} />
                    ))}
                  </div>
                  <span className={`text-[13px] font-medium ${MUTED}`}>{step} of 2</span>
                </>
              )}
            </div>
          )}

          {view === "signup" && (
            <>
              <PassPreview firstName={firstName} lastName={lastName} instagram={instagram} />
              {step === 1 ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    goStep(2);
                  }}
                >
                  <h1 className="font-heading font-bold text-[26px] leading-[1.1] tracking-[-0.03em]">Make your pass</h1>
                  <p className={`text-[15px] leading-[1.4] mt-1.5 mb-[18px] ${MUTED}`}>
                    This is the name hosts see on the guestlist and on your tickets.
                  </p>
                  <div className="flex gap-2.5 mb-3">
                    <FloatField id="signup-first" label="First name" autoComplete="given-name" className="flex-1"
                      value={firstName} onChange={(e) => setFirstName(e.target.value)} required />
                    <FloatField id="signup-last" label="Last name" autoComplete="family-name" className="flex-1"
                      value={lastName} onChange={(e) => setLastName(e.target.value)} required />
                  </div>
                  <FloatField id="signup-email" label="Email" type="email" name="email" autoComplete="username" className="mb-3"
                    autoCapitalize="none" value={email} onChange={(e) => setEmail(e.target.value)} required />
                  <FloatField id="signup-password" label="Password (6+ characters)" type={showPassword ? "text" : "password"}
                    name="password" autoComplete="new-password" minLength={6} className="mb-3" inputClassName="pr-16"
                    value={password} onChange={(e) => setPassword(e.target.value)} required>
                    {passwordToggle}
                  </FloatField>
                  <button type="submit" className={`${BTN_MAIN} mt-1.5`}>Continue</button>
                </form>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    withBusy(async () => {
                      if (!phone.trim()) throw new Error("Please enter your phone number.");
                      if (!instagram.trim()) throw new Error("Please enter your Instagram handle.");
                      const { needsConfirmation } = await api.auth.signUp(
                        email, password, `${firstName.trim()} ${lastName.trim()}`.trim(),
                        { phone, instagram: instagram.trim().replace(/^@/, "") },
                      );
                      if (needsConfirmation) go("check-email");
                      // else: session arrived; AuthContext unmounts this screen.
                    });
                  }}
                >
                  <h1 className="font-heading font-bold text-[26px] leading-[1.1] tracking-[-0.03em]">Let your friends find you</h1>
                  <p className={`text-[15px] leading-[1.4] mt-1.5 mb-[18px] ${MUTED}`}>
                    Last step. Friends find you by your @instagram, so they can see you&apos;re going and send you tickets.
                  </p>
                  <PhoneInput value={phone} onChange={setPhone} className="h-14 mb-3 rounded-2xl bg-secondary border-[hsl(240_10%_16%)]" />
                  <InstagramField id="signup-instagram" className="mb-3" value={instagram} onChange={setInstagram} />
                  <div className={`flex gap-2.5 items-start text-[13px] leading-[1.4] ${MUTED} px-3.5 py-3 rounded-[14px] bg-[hsl(270_90%_65%/0.08)] border border-[hsl(270_90%_65%/0.18)] mt-1 mb-[18px]`}>
                    <Lock className="w-4 h-4 shrink-0 mt-px text-primary" strokeWidth={2.2} />
                    Your phone number is only for hosts of events you join. We never post anything for you.
                  </div>
                  <button type="submit" disabled={busy} className={BTN_MAIN}>
                    {busy ? "Creating your pass…" : "Create my pass"}
                  </button>
                </form>
              )}
              {messages}
            </>
          )}

          {view === "signin" && (
            <>
              <h1 className="font-heading font-bold text-[26px] leading-[1.1] tracking-[-0.03em]">Welcome back</h1>
              <p className={`text-[15px] leading-[1.4] mt-1.5 mb-[18px] ${MUTED}`}>Sign in with your email and password.</p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  withBusy(async () => {
                    await api.auth.signInWithPassword(email, password);
                    const next = takeLoginNext();
                    if (next) window.location.assign(next);
                  });
                }}
              >
                <FloatField id="signin-email" label="Email" type="email" name="email" autoComplete="username" className="mb-3"
                  autoCapitalize="none" value={email} onChange={(e) => setEmail(e.target.value)} required />
                <FloatField id="signin-password" label="Password" type={showPassword ? "text" : "password"} name="password"
                  autoComplete="current-password" className="mb-3" inputClassName="pr-16"
                  value={password} onChange={(e) => setPassword(e.target.value)} required>
                  {passwordToggle}
                </FloatField>
                <button type="submit" disabled={busy} className={`${BTN_MAIN} mt-1.5`}>Sign in</button>
              </form>
              <button type="button" onClick={() => go("forgot")} className={`mt-4 mx-auto text-[14px] ${MUTED} hover:text-foreground`}>
                Forgot password?
              </button>
              {messages}
            </>
          )}

          {view === "check-email" && (
            <div className="flex flex-col items-center justify-center text-center flex-1 py-8">
              <div className="w-[92px] h-[92px] rounded-[28px] grid place-items-center mb-[26px] bg-[linear-gradient(135deg,hsl(270_90%_65%),hsl(320_90%_62%))] shadow-[0_20px_50px_-10px_hsl(290_90%_60%/0.6)]">
                <Mail className="w-10 h-10 text-white" strokeWidth={2} />
              </div>
              <h1 className="font-heading font-bold text-[26px] leading-[1.1] tracking-[-0.03em]">Check your inbox</h1>
              <p className={`text-[15px] leading-[1.4] mt-1.5 ${MUTED}`}>
                Tap the link we sent to <span className="font-semibold text-foreground break-all">{email}</span> and your pass is ready.
              </p>
              <p className={`text-[13px] mt-2 mb-6 ${MUTED}`}>Can&apos;t find it? Check your junk or spam folder.</p>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  withBusy(async () => {
                    await api.auth.resendConfirmation(email);
                    setNotice("Confirmation email re-sent.");
                    setBusy(false);
                  })
                }
                className={`${BTN_DARK} max-w-[320px]`}
              >
                Resend email
              </button>
              <button type="button" onClick={() => go("signin")} className={`mt-4 text-[14px] ${MUTED} hover:text-foreground`}>
                Back to sign in
              </button>
              {messages}
            </div>
          )}

          {view === "forgot" && (
            <>
              <h1 className="font-heading font-bold text-[26px] leading-[1.1] tracking-[-0.03em]">Reset password</h1>
              <p className={`text-[15px] leading-[1.4] mt-1.5 mb-[18px] ${MUTED}`}>We&apos;ll email you a link to set a new one.</p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  withBusy(async () => {
                    await api.auth.resetPassword(email);
                    go("forgot-sent");
                  });
                }}
              >
                <FloatField id="forgot-email" label="Email" type="email" autoComplete="email" className="mb-3"
                  autoCapitalize="none" value={email} onChange={(e) => setEmail(e.target.value)} required />
                <button type="submit" disabled={busy} className={`${BTN_MAIN} mt-1.5`}>Send reset link</button>
              </form>
              {messages}
            </>
          )}

          {view === "forgot-sent" && (
            <div className="flex flex-col items-center justify-center text-center flex-1 py-8">
              <div className="w-[92px] h-[92px] rounded-[28px] grid place-items-center mb-[26px] bg-[linear-gradient(135deg,hsl(270_90%_65%),hsl(320_90%_62%))] shadow-[0_20px_50px_-10px_hsl(290_90%_60%/0.6)]">
                <Mail className="w-10 h-10 text-white" strokeWidth={2} />
              </div>
              <h1 className="font-heading font-bold text-[26px] leading-[1.1] tracking-[-0.03em]">Check your email</h1>
              <p className={`text-[15px] leading-[1.4] mt-1.5 mb-6 ${MUTED}`}>
                If an account exists for <span className="font-semibold text-foreground break-all">{email}</span>, a password reset link is on its way.
              </p>
              <button type="button" onClick={() => go("signin")} className={`text-[14px] ${MUTED} hover:text-foreground`}>
                Back to sign in
              </button>
            </div>
          )}

          {/* Footer, pinned to the bottom: the switch between sign-up and
              sign-in, then the terms. */}
          <div className="mt-auto pt-6">
            {view === "signup" && (
              <p className={`text-center mb-5 text-[15px] ${MUTED}`}>
                Already have an account?{" "}
                <button type="button" onClick={() => go("signin")} className="font-semibold text-foreground">Sign in</button>
              </p>
            )}
            {view === "signin" && (
              <p className={`text-center mb-5 text-[15px] ${MUTED}`}>
                New here?{" "}
                <button type="button" onClick={() => go("signup")} className="font-semibold text-foreground">Create an account</button>
              </p>
            )}
            {legal}
            {copyright}
          </div>
        </div>
      </div>
    </div>
  );
}
