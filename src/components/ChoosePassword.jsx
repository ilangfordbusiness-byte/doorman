import { useState } from "react";
import { api } from "@/api/data";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

// Shown when an email address was confirmed away from where the sign-up was
// started (another device or browser, or the owner of the address never
// signed up). The address is proven, but the password typed at sign-up is not
// trusted and the server has already removed it. The person chooses their own
// here. Closing this page is safe: nobody else can sign in to the account.
//
// reason: "other-device"  the link was opened where no sign-up was started
//         "started-before" this browser did sign up, but the account had
//                          already been started somewhere else
//         "signed-in"      asked again on a later visit (app gate)
const COPY = {
  "other-device": {
    title: "Choose your password",
    lead: "Your email is confirmed. This link was opened on a different device or browser from the one that started the sign-up, so the password typed there was not kept.",
    note: "Didn't start a DoorMan account? Someone used your email address. Choose a password to make the account yours, or close this page to ignore it. Nobody else can sign in.",
  },
  "started-before": {
    title: "Choose your password",
    lead: "Your email is confirmed. An account had already been started with this email before you signed up here, so no password was saved.",
    note: "Choose your password now. If it was not you who started it before, they cannot sign in.",
  },
  "signed-in": {
    title: "Choose your password",
    lead: "Your email is confirmed, but this account has no password yet.",
    note: "Choose one now so you can sign in next time.",
  },
};

export default function ChoosePassword({ reason = "other-device", onDone }) {
  const copy = COPY[reason] || COPY["other-device"];
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(e) {
    e.preventDefault();
    if (password !== confirm) {
      setError("Passwords don't match.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.auth.updatePassword(password);
      await onDone?.();
    } catch (err) {
      setError(err.message || "Could not save the password");
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 overflow-y-auto bg-background screen-scroll">
      <div className="screen-fill flex items-center justify-center px-6 py-8">
        <div className="w-full max-w-sm text-center">
          <img src="/logo-256.png" alt="DoorMan" className="w-14 h-14 mx-auto mb-6 object-contain" />
          <h1 className="text-xl font-extrabold mb-2">{copy.title}</h1>
          <p className="text-sm text-muted-foreground mb-6">{copy.lead}</p>
          <form className="space-y-3 text-left" onSubmit={handleSubmit}>
            <Input
              className="h-12 rounded-xl bg-secondary/50 border-border"
              type="password" placeholder="Password (min 6 characters)"
              autoComplete="new-password" minLength={6}
              value={password} onChange={(e) => setPassword(e.target.value)} required
            />
            <Input
              className="h-12 rounded-xl bg-secondary/50 border-border"
              type="password" placeholder="Confirm password"
              autoComplete="new-password" minLength={6}
              value={confirm} onChange={(e) => setConfirm(e.target.value)} required
            />
            <Button disabled={busy} className="w-full h-12 rounded-xl font-semibold">
              Save password and continue
            </Button>
          </form>
          {error && <p className="mt-4 text-sm text-red-500">{error}</p>}
          <p className="mt-6 text-xs text-muted-foreground leading-relaxed">{copy.note}</p>
          <button type="button" onClick={() => api.auth.logout()}
            className="mt-4 text-sm text-muted-foreground hover:text-foreground">
            Sign out
          </button>
        </div>
      </div>
    </div>
  );
}
