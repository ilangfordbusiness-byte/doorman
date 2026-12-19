import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, Check, Clock, Loader2, Lock } from "lucide-react";
import { api } from "@/api/data";
import { cn } from "@/lib/utils";
import { useAuth } from "@/lib/AuthContext";
import { coverStyleFor } from "@/lib/eventCover";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import Avatar from "@/components/Avatar";
import LoadingSpinner from "@/components/LoadingSpinner";

// A guestlist link (/g/:token). Three steps on one screen: the password, your
// details (skipped with an account), done. No account is needed to ask; the
// pass is emailed if the host says yes. The server decides every answer
// (migration 20261225120000), this page only shows it.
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

// The password is kept for this tab (signing in reloads the page), and the
// address you asked with on this phone, so coming back shows "Request sent".
const read = (store, key) => { try { return store.getItem(key) || ""; } catch { return ""; } };
const write = (store, key, v) => { try { if (v) store.setItem(key, v); else store.removeItem(key); } catch { /* storage unavailable */ } };

const field = "h-14 rounded-2xl bg-white/[0.07] border-white/10 text-base px-4 placeholder:text-white/40 focus-visible:ring-primary";

export default function GuestlistRequest() {
  const { token } = useParams();
  const { isAuthenticated, user } = /** @type {any} */ (useAuth());
  const pwKey = `guestlist_pw_${token}`;
  const sentKey = `guestlist_sent_${token}`;
  const [password, setPassword] = useState(() => read(sessionStorage, pwKey));
  const [unlocked, setUnlocked] = useState(() => !!read(sessionStorage, pwKey));
  const [sentTo, setSentTo] = useState(() => read(localStorage, sentKey));
  const [details, setDetails] = useState({ name: "", email: "", instagram: "" });
  const [plusOne, setPlusOne] = useState(false);
  const [plusOneName, setPlusOneName] = useState("");
  const [stopped, setStopped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { data: link, isLoading, isError, refetch } = useQuery({
    queryKey: ["guestlistLink", token, isAuthenticated ? user?.id : null],
    queryFn: () => api.guestlistLinks.get(token),
    retry: 1,
  });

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
  const set = (k) => (e) => { setDetails((d) => ({ ...d, [k]: e.target.value })); setError(""); };

  async function openDoor(e) {
    e.preventDefault();
    if (busy) return;
    if (!password.trim()) { setError("Enter the password."); return; }
    setBusy(true);
    setError("");
    try {
      const state = await api.guestlistLinks.checkPassword(token, password);
      if (state === "ok") { write(sessionStorage, pwKey, password); setUnlocked(true); }
      else if (PASSWORD_ERRORS[state]) setError(PASSWORD_ERRORS[state]);
      else setStopped(state);
    } catch {
      setError("Something went wrong. Try again.");
    }
    setBusy(false);
  }

  async function request(e) {
    e.preventDefault();
    if (busy) return;
    const email = details.email.trim().toLowerCase();
    if (!isAuthenticated) {
      if (!details.name.trim()) { setError("Add your name."); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { setError("Check your email address. Your pass goes there."); return; }
    }
    setBusy(true);
    setError("");
    try {
      const { state } = await api.guestlistLinks.request(token, {
        password, ...(isAuthenticated ? { name: user?.full_name } : { name: details.name, email, instagram: details.instagram }),
        plus_one: plusOne, plus_one_name: plusOneName,
      });
      if (state === "sent" || state === "already") {
        if (isAuthenticated) await refetch();
        else { write(localStorage, sentKey, email); setSentTo(email); }
      } else if (PASSWORD_ERRORS[state]) {
        write(sessionStorage, pwKey, "");
        setPassword("");
        setUnlocked(false);
        setError(state === "locked" ? PASSWORD_ERRORS.locked : "The password has changed. Enter the new one.");
      } else if (state === "details") setError(isAuthenticated ? "Add your name to your profile first." : "Check your name and email address.");
      else if (state === "busy") setError("Too many requests from this connection. Try again in an hour.");
      else setStopped(state);
    } catch {
      setError("Something went wrong. Try again.");
    }
    setBusy(false);
  }

  const cover = ev.cover_image && !ev.cover_image.startsWith("__cover__") ? ev.cover_image : null;
  const coverStyle = cover ? undefined : coverStyleFor(ev.cover_image) || { background: "linear-gradient(140deg, hsl(270 70% 45%), hsl(320 70% 45%))" };
  const day = new Date(`${ev.date}T12:00:00`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const when = [day, ev.start_time, ev.venue_name].filter(Boolean).join(" · ");
  const mine = isAuthenticated ? link.my_status : null;
  const host = ev.host_name || "the host";
  const going = ["approved", "invited", "checked_in"].includes(mine);
  const stop = STOPPED[stopped || (["denied", "revoked"].includes(mine) ? "declined" : link.state)];
  const sent = !isAuthenticated ? sentTo : ["requested", "waitlist"].includes(mine) ? user?.email : "";
  const step = going ? "going" : sent ? "sent" : stop ? "stopped" : link.needs_password && !unlocked ? "password" : "details";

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
          <div className="text-center">
            <div className={cn("mx-auto rounded-3xl overflow-hidden shadow-[0_30px_80px_-20px_rgba(0,0,0,.9)] border border-white/15 transition-all duration-500", step === "details" ? "w-24" : "w-44")}>
              {cover ? <img src={cover} alt="" className="w-full h-auto" /> : <div className="w-full aspect-square" style={coverStyle} />}
            </div>
            <p className="mt-5 text-[11px] font-bold uppercase tracking-[0.25em] text-white/60">Guestlist</p>
            <h1 className="font-heading font-bold text-[30px] leading-[1.08] tracking-tight mt-1.5 text-balance">{ev.title}</h1>
            <p className="text-sm text-white/70 mt-2">{when}</p>
          </div>

          <div key={step} className="mt-7 rounded-[28px] border border-white/12 bg-black/45 backdrop-blur-2xl p-5 animate-in fade-in slide-in-from-bottom-4 duration-500 motion-reduce:animate-none">
            {step === "password" && (
              <form onSubmit={openDoor}>
                <label htmlFor="gl-password" className="flex items-center justify-center gap-2 text-sm font-medium text-white/80"><Lock className="w-4 h-4" /> Enter the password</label>
                <Input id="gl-password" value={password} onChange={(e) => { setPassword(e.target.value); setError(""); }} maxLength={30}
                  autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} aria-invalid={!!error} placeholder="••••"
                  className={cn(field, "mt-3 h-16 text-center text-2xl md:text-2xl font-bold tracking-[0.15em]", error && "border-red-400/70")} />
                <Problem text={error} />
                <Go busy={busy}>Continue</Go>
              </form>
            )}

            {step === "details" && (
              <form onSubmit={request} noValidate>
                {isAuthenticated ? (
                  <div className="flex items-center gap-3">
                    <Avatar src={user?.profile_picture} name={user?.full_name || user?.email} size="w-12 h-12" textClass="text-base" />
                    <div className="min-w-0">
                      <p className="font-semibold truncate">{user?.full_name}</p>
                      <p className="text-xs text-white/60 truncate">{user?.email}</p>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    <Input value={details.name} onChange={set("name")} maxLength={80} autoComplete="name" autoCapitalize="words" placeholder="Full name" aria-label="Full name" className={field} />
                    <Input value={details.email} onChange={set("email")} type="email" inputMode="email" autoComplete="email" autoCapitalize="none" placeholder="Email, for your pass" aria-label="Email" className={field} />
                    <div className="relative">
                      <span className="absolute left-4 top-1/2 -translate-y-1/2 text-white/40">@</span>
                      <Input value={details.instagram} onChange={set("instagram")} maxLength={31} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="Instagram (optional)" aria-label="Instagram, optional" className={cn(field, "pl-9")} />
                    </div>
                  </div>
                )}
                {ev.plus_one_allowed && (
                  <div className="mt-4">
                    <label className="flex items-center justify-between gap-3 text-sm font-medium px-1">
                      Bringing a plus-one?
                      <Switch checked={plusOne} onCheckedChange={setPlusOne} />
                    </label>
                    {plusOne && <Input value={plusOneName} onChange={(e) => setPlusOneName(e.target.value)} maxLength={80} placeholder="Their name" aria-label="Plus-one's name" className={cn(field, "mt-2.5")} />}
                  </div>
                )}
                <Problem text={error} />
                <Go busy={busy}>Request guestlist</Go>
                {!isAuthenticated && (
                  <p className="text-center text-[13px] text-white/60 mt-4">
                    On DoorMan already? <button type="button" onClick={() => api.auth.redirectToLogin(window.location.href)} className="font-semibold text-white underline underline-offset-4">Sign in</button>
                  </p>
                )}
              </form>
            )}

            {step === "sent" && (
              <Result Icon={Clock} tone="bg-amber-300 text-black" title={mine === "waitlist" ? "You're on the waitlist" : "Request sent"}>
                If {host} says yes, we&apos;ll email your pass to <span className="font-semibold text-white break-all">{sent}</span>
                {!isAuthenticated && (
                  <button type="button" onClick={() => { write(localStorage, sentKey, ""); setSentTo(""); setDetails({ name: "", email: "", instagram: "" }); setPlusOne(false); setPlusOneName(""); }}
                    className="block mx-auto mt-5 text-[13px] font-semibold text-white underline underline-offset-4">Ask for someone else</button>
                )}
              </Result>
            )}
            {step === "going" && (
              <Result Icon={Check} tone="bg-emerald-400 text-black" title="You're on the list">
                Your pass is ready. Show it at the door.
                <Button asChild className="w-full h-14 rounded-2xl text-base font-bold mt-5"><Link to={`/pass/${ev.id}`}>Open my pass</Link></Button>
              </Result>
            )}
            {step === "stopped" && <Result Icon={Lock} tone="bg-white/15" title={stop[0]}>{stop[1]}</Result>}
          </div>

          {!going && link.state !== "over" && step !== "password" && (
            <Link to={`/event/${ev.id}`} className="block text-center text-[13px] text-white/60 mt-5">{ev.is_paid ? "See the event and tickets" : "See the event"}</Link>
          )}
        </div>
      </div>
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
