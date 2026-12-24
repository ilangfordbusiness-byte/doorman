import { Suspense, lazy, useState } from "react";
import { ChevronRight } from "lucide-react";
import Avatar from "./Avatar";

// Opens on a tap; loaded then, so the event page doesn't wait for it.
const SuggestionProfile = lazy(() => import("./SuggestionProfile"));

// Why a person is shown to a viewer with no ticket (get_event_attendees'
// preview): a friend, friends in common, or a past night you were both at.
const REASON_STYLE = {
  friend: "text-emerald-300 bg-emerald-400/10 border-emerald-400/20",
  mutual: "text-cyan-300 bg-cyan-400/10 border-cyan-400/20",
  night: "text-violet-300 bg-violet-400/10 border-violet-400/20",
};

function reasonLabel(g) {
  if (g.reason === "friend") return "Your friend";
  if (g.reason === "mutual") {
    const n = Number(g.mutual || 0);
    const first = Array.isArray(g.via) && g.via[0] ? String(g.via[0]).split(" ")[0] : null;
    if (n === 1 && first) return `Friends with ${first}`;
    return `${n} mutual friend${n === 1 ? "" : "s"}`;
  }
  if (g.reason === "night" && g.night) return `Also at ${g.night}`;
  return null;
}

// Clickable attendee rows. Tapping a row opens the person's profile
// (SuggestionProfile — enlargeable photo, Instagram, mutual friends, Add
// Friend). Shared by the inline "Who's Going" preview and the full-list modal.
export default function AttendeeList({ attendees, myEmail, friends = [], sentSet = new Set(), onSend }) {
  const [viewing, setViewing] = useState(null);

  return (
    <div className="space-y-2">
      {attendees.map((g) => (
        <button
          key={g.email}
          onClick={() => setViewing(g)}
          className="w-full flex items-center gap-3 bg-secondary/40 rounded-xl px-3 py-2.5 border border-border/50 hover:border-primary/30 transition-colors active:scale-[0.99] text-left"
        >
          <Avatar src={g.avatar_url} name={g.name || g.email} email={g.email} size="w-8 h-8" textClass="text-xs" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium truncate">{g.name || g.email}</p>
            {reasonLabel(g) ? (
              <span className={`inline-block mt-0.5 text-[10px] px-1.5 py-0.5 rounded-full border ${REASON_STYLE[g.reason]}`}>
                {reasonLabel(g)}
              </span>
            ) : (
              <p className="text-[10px] text-muted-foreground uppercase tracking-wider">
                {g.status === "checked_in" ? "Checked In" : "Going"}
              </p>
            )}
          </div>
          <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
        </button>
      ))}

      {viewing && (
        <Suspense fallback={null}>
          <SuggestionProfile
            user={{ email: viewing.email, full_name: viewing.name, profile_picture: viewing.avatar_url, instagram: viewing.instagram, snapchat: viewing.snapchat }}
            myEmail={myEmail}
            myFriends={friends}
            sent={sentSet.has(viewing.email) || friends.some((f) => f.email === viewing.email)}
            onSend={onSend ? () => { onSend({ email: viewing.email, full_name: viewing.name, profile_picture: viewing.avatar_url }); setViewing(null); } : undefined}
            onClose={() => setViewing(null)}
          />
        </Suspense>
      )}
    </div>
  );
}
