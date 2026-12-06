import { useEffect, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { Link2Off, WifiOff } from "lucide-react";
import { api } from "@/api/data";
import { Button } from "@/components/ui/button";
import LoadingSpinner from "@/components/LoadingSpinner";
import { stashRefFromUrl } from "@/lib/promoterRef";
import { shortLinkTarget } from "@/lib/shortLinks";

// /e/<event slug> and /e/<event slug>/<promoter link name>.
//
// A short link is only another spelling of the long one. This page looks the
// names up, then replaces itself with /event/<id>[?ref=<tracking code>], so
// everything after it (the event page, sign-up, checkout attribution) is the
// same code path as a long link. Works signed out.
export default function ShortLink() {
  const { slug, name } = useParams();
  const { search } = useLocation();
  const navigate = useNavigate();
  // "loading" | "invalid" | "error"
  const [state, setState] = useState(slug ? "loading" : "invalid");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!slug) {
      setState("invalid");
      return undefined;
    }
    let cancelled = false;
    setState("loading");
    api.shortLinks.resolve(slug, name)
      .then((res) => {
        if (cancelled) return;
        if (!res) {
          setState("invalid");
          return;
        }
        const target = shortLinkTarget(res.event_id, res.tracking_code, search);
        // App.jsx stashes ?ref= once, at page load, from the address bar, and
        // that was the short link. Do the same for the long link we are about
        // to open: it stores promoter_ref_<eventId> and counts the click once
        // (captureRef dedupes per browser session, so the event page's own
        // capture does not count it again).
        stashRefFromUrl(target);
        navigate(target, { replace: true });
      })
      .catch(() => {
        if (!cancelled) setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [slug, name, attempt]);

  if (state === "loading") return <LoadingSpinner fullScreen />;

  const invalid = state === "invalid";
  const Icon = invalid ? Link2Off : WifiOff;
  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-6">
      <div className="max-w-sm w-full text-center">
        <div className="w-14 h-14 rounded-2xl bg-secondary/60 border border-border flex items-center justify-center mx-auto mb-5">
          <Icon className="w-6 h-6 text-muted-foreground" />
        </div>
        <h1 className="font-heading font-bold text-xl mb-2">
          {invalid ? "This link isn't valid" : "Couldn't open this link"}
        </h1>
        <p className="text-sm text-muted-foreground mb-6">
          {invalid
            ? "The event it points to may have ended or the link may be mistyped. Ask whoever sent it for a new one."
            : "Check your connection and try again."}
        </p>
        <div className="space-y-2">
          {!invalid && (
            <Button className="w-full h-12 rounded-xl font-semibold" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </Button>
          )}
          <Button
            variant={invalid ? "default" : "outline"}
            className="w-full h-12 rounded-xl font-semibold"
            onClick={() => navigate("/", { replace: true })}
          >
            Go to Home
          </Button>
        </div>
      </div>
    </div>
  );
}
