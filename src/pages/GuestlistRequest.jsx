import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Check, ChevronLeft, Clock, Loader2, Lock, Mail } from "lucide-react";
import { api } from "@/api/data";
import { cn } from "@/lib/utils";
import { useAuth } from "@/lib/AuthContext";
import { isNative } from "@/lib/native";
import { APP_STORE_URL } from "@/lib/appStore";
import { isIOS } from "@/lib/calendar";
import { coverStyleFor } from "@/lib/eventCover";
import { avatarPromptDue, firstMissing } from "@/lib/profileSetup";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import Avatar from "@/components/Avatar";
import FloatField from "@/components/FloatField";
import GoogleIcon from "@/components/GoogleIcon";
import InstagramField from "@/components/InstagramField";
import LoadingSpinner from "@/components/LoadingSpinner";

// Loaded when needed: both bring the phone library.
const PhoneInput = lazy(() => import("@/components/PhoneInput"));
const ProfileSetupFlow = lazy(() => import("@/components/ProfileSetupFlow"));

// A guestlist link (/g/:token), one screen: the password, then an account (make
// one or sign in, right here), then the request goes to the host by itself.
// A new account gives the same details as the normal sign-up (Login): name,
// email and password, then phone and Instagram, then a picture they can skip.
// Already signed in, it is the password and one tap; an account with details
// missing (Google gives no phone or Instagram) adds them before the request. The answer shows on this
// same link. The server decides every answer (migration 20261225120000).
const STOPPED = {
  off: ["This link is turned off", "Ask the host for a new one."],
  closed: ["Requests have closed", "The host has stopped taking requests."],
  full: ["The guestlist is full", "Every place on this link has been taken."],
  over: ["This event is over", "Catch the next one."],
  declined: ["You can't ask again", "The host has already answered your request."],
  not_found: ["This link doesn't work", "Ask the host to send it again."],
};
const PASSWORD_ERRORS = {
  wrong_password: "That's not it. Check with whoever sent you the link.",
  locked: "Too many tries. Wait 15 minutes and try again.",
};

// What the guest wants to send. Kept on this phone while they make an account
// or sign in, because all of those leave the page: Google, the link in the
// confirmation email, and the app's own switch to signed-in pages.
const ASK_MAX_AGE = 24 * 60 * 60e3;
function readAsk(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v && Date.now() - v.at < ASK_MAX_AGE ? v : null;
  } catch { return null; }
}
function writeAsk(key, v) {
  try { if (v) localStorage.setItem(key, JSON.stringify({ ...v, at: Date.now() })); else localStorage.removeItem(key); } catch { /* storage unavailable */ }
}

// Google refuses to sign people in inside these apps' own browsers, where a
// shared link often opens, so the button is left out there.
const IN_APP_BROWSER = /Instagram|FBAN|FBAV|Snapchat|TikTok|musical_ly|Bytedance/i.test(navigator.userAgent);

const WAITING = ["requested", "waitlist"];
const GOING = ["approved", "invited", "checked_in"];
const fieldClass = "mb-2.5";
const inputClass = "!bg-white/[0.07] !border-white/10";

export default function GuestlistRequest() {
  const { token } = useParams();
  const { isAuthenticated, user, checkAppState } = /** @type {any} */ (useAuth());
  const askKey = `guestlist_ask_${token}`;
  const [saved] = useState(() => readAsk(askKey));
  const [password, setPassword] = useState(saved?.password || "");
  const [unlocked, setUnlocked] = useState(!!saved);
  const [mode, setMode] = useState("new"); // "new" account | "signin" | "check-email" | "reset-sent"
  const [form, setForm] = useState({ first: "", last: "", email: "", secret: "", phone: "", instagram: "" });
  const [part, setPart] = useState(1); // of a new account: 1 name, email, password; 2 phone, Instagram
  const [justSent, setJustSent] = useState(false);
  const [plusOne, setPlusOne] = useState(!!saved?.plusOne);
  const [plusOneName, setPlusOneName] = useState(saved?.plusOneName || "");
  const [stopped, setStopped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const autoSent = useRef(false);
  const { data: link, isLoading, isError, refetch } = useQuery({
    queryKey: ["guestlistLink", token, isAuthenticated ? user?.id : null],
    queryFn: () => api.guestlistLinks.get(token),
    retry: 1,
    // The host's answer shows up here without a reload.
    refetchInterval: (q) => (WAITING.includes(q.state.data?.my_status) ? 15e3 : false),
  });

  // Back from making an account or signing in: send what they asked for.
  const ready = isAuthenticated && !firstMissing(user, false) && !!link;
  useEffect(() => {
    if (!ready || autoSent.current || !readAsk(askKey)?.send) return;
    autoSent.current = true;
    writeAsk(askKey, null);
    if (!link.my_status && link.state === "open") send();
  }, [ready]);

  if (isLoading) return <LoadingSpinner fullScreen />;
  if (isError || !link) return (
    <div className="min-h-screen grid place-items-center px-6 text-center">
      <div>
        <h1 className="font-heading font-bold text-xl">{isError ? "Couldn't load this link" : "This link doesn't work"}</h1>
        <p className="text-sm text-muted-foreground mt-2 mb-6">{isError ? "Check your connection and try again." : "Ask the host to send it again."}</p>
        {isError ? <Button onClick={() => refetch()}>Try again</Button> : <Button asChild><Link to="/">Go to DoorMan</Link></Button>}
      </div>
    </div>
  );

  const ev = link.event;
  const put = (k) => (v) => { setForm((f) => ({ ...f, [k]: v })); setError(""); };
  const set = (k) => (e) => put(k)(e.target.value);
  const go = (m) => { setMode(m); setPart(1); setError(""); setNotice(""); };

  async function attempt(fn) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await fn();
    } catch (e) {
      setError(/invalid login/i.test(e?.message || "") ? "Wrong email or password." : e?.message || "Something went wrong. Try again.");
    }
    setBusy(false);
  }

  const openDoor = (e) => {
    e.preventDefault();
    if (!password.trim()) { setError("Enter the password."); return; }
    attempt(async () => {
      const state = await api.guestlistLinks.checkPassword(token, password);
      if (state === "ok") setUnlocked(true);
      else if (PASSWORD_ERRORS[state]) setError(PASSWORD_ERRORS[state]);
      else setStopped(state);
    });
  };

  function send() {
    return attempt(async () => {
      const { state } = await api.guestlistLinks.request(token, { password, plus_one: plusOne, plus_one_name: plusOneName });
      if (state === "sent" || state === "already") { await refetch(); setJustSent(true); }
      else if (PASSWORD_ERRORS[state]) {
        setPassword("");
        setUnlocked(false);
        setError(state === "locked" ? PASSWORD_ERRORS.locked : "The password has changed. Enter the new one.");
      } else if (state === "details") setError("Add your name.");
      else setStopped(state);
    });
  }

  const keepAsk = () => writeAsk(askKey, { password, plusOne, plusOneName, send: true });

  const join = (e) => {
    e.preventDefault();
    const email = form.email.trim();
    if (mode === "new" && (!form.first.trim() || !form.last.trim())) { setError("Add your first and last name."); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setError("Check your email address."); return; }
    if (form.secret.length < (mode === "new" ? 6 : 1)) { setError(mode === "new" ? "Use at least 6 characters for your DoorMan password." : "Enter your DoorMan password."); return; }
    if (mode === "new" && part === 1) { setPart(2); setError(""); return; }
    if (mode === "new" && !form.phone.trim()) { setError("Add your phone number."); return; }
    if (mode === "new" && !form.instagram.trim()) { setError("Add your Instagram handle."); return; }
    attempt(async () => {
      keepAsk();
      if (mode === "signin") { await api.auth.signInWithPassword(email, form.secret); return; }
      try {
        const { needsConfirmation } = await api.auth.signUp(email, form.secret, `${form.first.trim()} ${form.last.trim()}`,
          { phone: form.phone, instagram: form.instagram.trim().replace(/^@/, "") });
        if (needsConfirmation) setMode("check-email");
      } catch (err) {
        if (!/already (exists|registered)/i.test(err?.message || "")) throw err;
        go("signin");
        setForm((f) => ({ ...f, secret: "" }));
        setNotice("You already have an account. Sign in to request.");
      }
    });
  };

  const withGoogle = () => attempt(async () => { keepAsk(); await api.auth.signInWithGoogle(window.location.href); });
  const resend = () => attempt(async () => { await api.auth.resendConfirmation(form.email); setNotice("Sent again."); });
  const forgot = () => {
    if (!form.email.trim()) { setError("Enter your email first."); return; }
    attempt(async () => { await api.auth.resetPassword(form.email); setMode("reset-sent"); });
  };

  const cover = ev.cover_image && !ev.cover_image.startsWith("__cover__") ? ev.cover_image : null;
  const coverStyle = cover ? undefined : coverStyleFor(ev.cover_image) || { background: "linear-gradient(140deg, hsl(270 70% 45%), hsl(320 70% 45%))" };
  const day = new Date(`${ev.date}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const when = [day, ev.start_time, ev.venue_name].filter(Boolean).join(" · ");
  const mine = isAuthenticated ? link.my_status : null;
  const first = user?.full_name?.trim().split(/\s+/)[0];
  const host = ev.host_name || "the host";
  const stop = STOPPED[stopped || (["denied", "revoked"].includes(mine) ? "declined" : link.state)];
  const step = GOING.includes(mine) ? "going" : WAITING.includes(mine) ? "sent" : stop ? "stopped"
    : link.needs_password && !unlocked ? "password" : isAuthenticated ? "ask" : mode === "check-email" || mode === "reset-sent" ? mode : "join";
  const small = step === "join";

  // The app's own sign-up screens, for what is still missing. They come before
  // the request; the picture, which is optional, comes after it is sent. Guests
  // who asked before these were required add them when they open the link again.
  const details = ["ask", "sent", "going"].includes(step) && !!firstMissing(user, false);
  const note = !details ? "Your request has been sent" : step === "going" ? "Final steps to get your ticket" : step === "sent" ? "Final steps for your request" : "";
  if (details || (step === "sent" && justSent && avatarPromptDue(user))) {
    return (
      <Suspense fallback={<LoadingSpinner fullScreen />}>
        <ProfileSetupFlow key={details ? "details" : "photo"} me={user} photo={!details} note={note} onDone={checkAppState} />
      </Suspense>
    );
  }

  const poster = cover ? <img src={cover} alt="" className="w-full h-auto" /> : <div className="w-full aspect-square" style={coverStyle} />;
  const plusOneRow = ev.plus_one_allowed && (
    <div className="mt-4">
      <label className="flex items-center justify-between gap-3 text-sm font-medium px-1">
        Bringing a plus-one?
        <Switch checked={plusOne} onCheckedChange={setPlusOne} />
      </label>
      {plusOne && <FloatField id="gl-plus" label="Their name" maxLength={80} autoComplete="off" className="mt-2.5" inputClassName={inputClass} value={plusOneName} onChange={(e) => setPlusOneName(e.target.value)} />}
    </div>
  );

  return (
    <div className="relative min-h-[100dvh] overflow-hidden bg-black text-white">
      <div className="absolute inset-0" aria-hidden="true">
        {cover
          ? <img src={cover} alt="" className="w-full h-full object-cover scale-125 blur-3xl opacity-70" />
          : <div className="w-full h-full scale-125 blur-3xl opacity-70" style={coverStyle} />}
        <div className="absolute inset-0 bg-gradient-to-b from-black/40 via-black/60 to-black" />
      </div>

      <div className="relative max-w-md mx-auto min-h-[100dvh] px-5 pt-[calc(env(safe-area-inset-top)+16px)] pb-[calc(env(safe-area-inset-bottom)+24px)] flex flex-col">
        <div className="flex items-center justify-between h-9">
          <a href="/" className="inline-flex items-center gap-1.5 text-xs font-semibold text-white/80"><img src="/logo-256.png" alt="" className="w-4 h-4" /> DoorMan</a>
        </div>

        <div className="flex-1 flex flex-col justify-center py-6">
          {small ? (
            <div className="flex items-center gap-3.5">
              <div className="w-[68px] shrink-0 rounded-2xl overflow-hidden border border-white/15">{poster}</div>
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-[0.25em] text-white/60">Guestlist</p>
                <h1 className="font-heading font-bold text-xl tracking-tight leading-[1.1] mt-0.5 line-clamp-2">{ev.title}</h1>
                <p className="text-[13px] text-white/70 mt-1 truncate">{when}</p>
              </div>
            </div>
          ) : (
            <div className="text-center">
              <div className="mx-auto w-44 rounded-3xl overflow-hidden shadow-[0_30px_80px_-20px_rgba(0,0,0,.9)] border border-white/15">{poster}</div>
              <p className="mt-5 text-[11px] font-bold uppercase tracking-[0.25em] text-white/60">Guestlist</p>
              <h1 className="font-heading font-bold text-[30px] leading-[1.08] tracking-tight mt-1.5 text-balance">{ev.title}</h1>
              <p className="text-sm text-white/70 mt-2">{when}</p>
            </div>
          )}

          <div key={step} className={cn(small ? "mt-5" : "mt-7", "rounded-[28px] border border-white/12 bg-black/45 backdrop-blur-2xl p-5 animate-in fade-in slide-in-from-bottom-4 duration-500 motion-reduce:animate-none")}>
            {step === "password" && (
              <form onSubmit={openDoor}>
                <label htmlFor="gl-password" className="flex items-center justify-center gap-2 text-sm font-medium text-white/80"><Lock className="w-4 h-4" /> Enter the password</label>
                <Input id="gl-password" value={password} onChange={(e) => { setPassword(e.target.value); setError(""); }} maxLength={30}
                  autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} aria-invalid={!!error} placeholder="••••"
                  className={cn("rounded-2xl bg-white/[0.07] border-white/10 placeholder:text-white/40 focus-visible:ring-primary mt-3 h-16 text-center text-2xl md:text-2xl font-bold tracking-[0.15em]", error && "border-red-400/70")} />
                <Problem text={error} />
                <Go busy={busy}>Continue</Go>
              </form>
            )}

            {step === "join" && (
              <>
                {part === 2 ? (
                  <div className="flex items-center gap-3 mb-4">
                    <button type="button" aria-label="Back" onClick={() => { setPart(1); setError(""); }} className="w-10 h-10 shrink-0 rounded-xl bg-white/[0.07] border border-white/10 grid place-items-center"><ChevronLeft className="w-[18px] h-[18px]" strokeWidth={2.4} /></button>
                    <div>
                      <h2 className="font-heading font-bold text-lg leading-tight">Let your friends find you</h2>
                      <p className="text-xs text-white/60">Last step</p>
                    </div>
                  </div>
                ) : <div className="grid grid-cols-2 p-1 rounded-2xl bg-white/[0.07] mb-4" role="tablist">
                  {[["new", "I'm new"], ["signin", "I have an account"]].map(([m, label]) => (
                    <button key={m} type="button" role="tab" aria-selected={mode === m} onClick={() => go(m)}
                      className={cn("h-10 rounded-xl text-sm font-semibold transition-colors", mode === m ? "bg-white text-black" : "text-white/70")}>{label}</button>
                  ))}
                </div>}
                {!IN_APP_BROWSER && part === 1 && (
                  <>
                    <button type="button" disabled={busy} onClick={withGoogle} className="w-full h-12 rounded-2xl bg-white/[0.07] border border-white/10 font-semibold text-[15px] flex items-center justify-center gap-2.5 disabled:opacity-60">
                      <GoogleIcon /> Continue with Google
                    </button>
                    <div className="flex items-center gap-3 my-3 text-xs text-white/50 before:flex-1 before:h-px before:bg-white/10 after:flex-1 after:h-px after:bg-white/10">or</div>
                  </>
                )}
                <form onSubmit={join} noValidate>
                  {part === 1 ? (
                    <>
                      {mode === "new" && (
                        <div className="flex gap-2.5 mb-2.5">
                          <FloatField id="gl-first" label="First name" maxLength={40} autoComplete="given-name" autoCapitalize="words" className="flex-1 min-w-0" inputClassName={inputClass} value={form.first} onChange={set("first")} />
                          <FloatField id="gl-last" label="Last name" maxLength={40} autoComplete="family-name" autoCapitalize="words" className="flex-1 min-w-0" inputClassName={inputClass} value={form.last} onChange={set("last")} />
                        </div>
                      )}
                      <FloatField id="gl-email" label="Email" type="email" inputMode="email" name="email" autoComplete="username" autoCapitalize="none" className={fieldClass} inputClassName={inputClass} value={form.email} onChange={set("email")} />
                      <FloatField id="gl-secret" label={mode === "new" ? "Choose a DoorMan password" : "DoorMan password"} type="password" name="password" autoComplete={mode === "new" ? "new-password" : "current-password"} className={fieldClass} inputClassName={inputClass} value={form.secret} onChange={set("secret")} />
                    </>
                  ) : (
                    <>
                      <Suspense fallback={<div className="h-14 mb-2.5 rounded-2xl bg-white/[0.07]" />}>
                        <PhoneInput value={form.phone} onChange={put("phone")} className="h-14 mb-2.5 rounded-2xl bg-white/[0.07] border-white/10" />
                      </Suspense>
                      <InstagramField id="gl-instagram" maxLength={31} className={fieldClass} inputClassName={inputClass} value={form.instagram} onChange={put("instagram")} />
                      <p className="flex gap-2 items-start text-[12px] leading-snug text-white/60 px-1"><Lock className="w-3.5 h-3.5 shrink-0 mt-px" /> Your phone number is only for hosts of events you join. We never post anything for you.</p>
                    </>
                  )}
                  {(mode === "signin" || part === 2) && plusOneRow}
                  {notice && <p role="status" className="text-sm text-amber-200 text-center mt-3">{notice}</p>}
                  <Problem text={error} />
                  <Go busy={busy}>{mode === "signin" ? "Sign in & request" : part === 1 ? "Continue" : "Create account & request"}</Go>
                </form>
                {mode === "signin" ? (
                  <button type="button" disabled={busy} onClick={forgot} className="block mx-auto mt-3.5 text-[13px] text-white/60 underline underline-offset-4">Forgot your password?</button>
                ) : (
                  <p className="text-center text-[11px] leading-normal text-white/45 mt-3.5">
                    By creating an account you agree to the <a href="/terms" className="underline underline-offset-2">Terms</a> and <a href="/privacy" className="underline underline-offset-2">Privacy Policy</a>.
                  </p>
                )}
              </>
            )}

            {step === "ask" && (
              <form onSubmit={(e) => { e.preventDefault(); send(); }} noValidate>
                <div className="flex items-center gap-3">
                  <Avatar src={user?.profile_picture} name={user?.full_name || user?.email} look={user?.avatar_look || ""} size="w-12 h-12" textClass="text-base" />
                  <div className="min-w-0">
                    <p className="font-semibold truncate">{user?.full_name || "Your account"}</p>
                    <p className="text-xs text-white/60 truncate">{user?.email}</p>
                  </div>
                </div>
                {plusOneRow}
                <Problem text={error} />
                <Go busy={busy}>Request guestlist</Go>
              </form>
            )}

            {step === "check-email" && (
              <Result Icon={Mail} tone="bg-primary text-white" title="Confirm your email">
                Tap the link we sent to <span className="font-semibold text-white [overflow-wrap:anywhere] inline-block">{form.email.trim()}</span>. It brings you back here and sends your request.
                <p className="mt-4 rounded-2xl bg-amber-300/15 text-amber-200 font-semibold px-4 py-3">Not there? Check your spam or junk folder.</p>
                {notice && <p role="status" className="text-emerald-300 mt-3">{notice}</p>}
                <Problem text={error} />
                <button type="button" disabled={busy} onClick={resend} className="block mx-auto mt-4 text-[13px] font-semibold text-white underline underline-offset-4">Send it again</button>
              </Result>
            )}
            {step === "reset-sent" && (
              <Result Icon={Mail} tone="bg-primary text-white" title="Check your inbox">
                Use the link in the email to set a new password, then open this guestlist link again. Not there? Check your spam or junk folder.
                <button type="button" onClick={() => go("signin")} className="block mx-auto mt-5 text-[13px] font-semibold text-white underline underline-offset-4">Back to sign in</button>
              </Result>
            )}

            {step === "sent" && (
              <Result Icon={Clock} tone="bg-amber-300 text-black" title={mine === "waitlist" ? "You're on the waitlist" : "Request sent"}>
                {first ? `Thanks ${first}. ` : ""}{host} will decide. Open this link again any time to see the answer.
                <InTheApp email={user?.email} text="It's in your DoorMan account too, under Discover > Invites." />
              </Result>
            )}
            {step === "going" && (
              <Result Icon={Check} tone="bg-emerald-400 text-black" title="You're on the list">
                {first ? `See you there, ${first}. ` : ""}Show your pass at the door.
                <Button asChild className="w-full h-14 rounded-2xl text-base font-bold mt-5"><Link to={`/pass/${ev.id}`}>Open my pass</Link></Button>
                <InTheApp email={user?.email} text="Your ticket is in your DoorMan account too, under Discover > Invites." />
              </Result>
            )}
            {step === "stopped" && <Result Icon={Lock} tone="bg-white/15" title={stop[0]}>{stop[1]}</Result>}
          </div>

          {["sent", "stopped"].includes(step) && link.state !== "over" && (
            <Link to={`/event/${ev.id}`} className="block text-center text-[13px] text-white/60 mt-5">{ev.is_paid ? "See the event and tickets" : "See the event"}</Link>
          )}
        </div>
      </div>
    </div>
  );
}

// The place belongs to the account, so it is in the app like any other ticket.
// The store page shows "Open" when the app is already installed.
function InTheApp({ email, text }) {
  return (
    <div className="mt-4 pt-4 border-t border-white/10 text-[13px]">
      <p>{text}</p>
      {isIOS() && !isNative() && (
        <p className="mt-1.5"><a href={APP_STORE_URL} className="font-semibold text-white underline underline-offset-4">Open the app</a> and sign in with <span className="[overflow-wrap:anywhere]">{email}</span></p>
      )}
    </div>
  );
}

function Problem({ text }) {
  return text ? <p role="alert" className="text-sm text-red-300 text-center mt-3">{text}</p> : null;
}

function Go({ busy, children }) {
  return (
    <button type="submit" disabled={busy} className="mt-4 w-full h-14 rounded-2xl bg-white text-black font-heading font-bold text-base flex items-center justify-center gap-2 active:scale-[0.98] transition-transform disabled:opacity-70">
      {busy ? <Loader2 className="w-5 h-5 animate-spin" aria-label="Sending" /> : <>{children} <ArrowRight className="w-5 h-5" /></>}
    </button>
  );
}

function Result({ Icon, tone, title, children }) {
  return (
    <div className="text-center py-2" role="status">
      <div className={cn("w-16 h-16 rounded-full grid place-items-center mx-auto animate-in zoom-in-50 duration-500 motion-reduce:animate-none", tone)}><Icon className="w-8 h-8" strokeWidth={2.5} /></div>
      <h2 className="font-heading font-bold text-2xl mt-4">{title}</h2>
      <div className="text-sm text-white/70 mt-1.5">{children}</div>
    </div>
  );
}
