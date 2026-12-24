import { useState, useEffect, useRef } from "react";
import { api } from "@/api/data";
import { LockedTeaser } from "@/components/SignedOutPreview";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { Users, Lock, Loader2 } from "lucide-react";
import CountUp from "@/components/CountUp";
import { Button } from "@/components/ui/button";
import AttendeeList from "./AttendeeList";
import Avatar from "./Avatar";
import AttendeesModal from "./AttendeesModal";
import AttendeeSearchInput from "./AttendeeSearchInput";
import { useAllAttendees } from "@/hooks/useAllAttendees";
import { filterAttendees } from "@/lib/attendeeSearch";

const PREVIEW = 10;

// Served by the get_event_attendees RPC (client RLS only exposes your own
// entry). Shows a 10-person preview; "View all" opens the full list. Typing in
// the search box loads the complete list once and filters it inline.
export default function WhoIsGoing({ eventId, myEmail, visibility = "show_names", unlocked = false, anon = false, paid = true, onPrompt }) {
  const { data: me } = useCurrentUser();
  const [preview, setPreview] = useState([]);
  // No ticket: the RPC sends up to 3 people going, most relevant first.
  const [teaser, setTeaser] = useState([]);
  const [goingCount, setGoingCount] = useState(0);
  const [friends, setFriends] = useState([]);
  const [sentSet, setSentSet] = useState(new Set());
  const [loading, setLoading] = useState(true);
  const [showAll, setShowAll] = useState(false);
  const [query, setQuery] = useState("");

  // The preview already holds everyone when the event is small; otherwise the
  // first keystroke pulls the full list so search covers every attendee.
  const searching = query.trim() !== "";
  const needsFullList = goingCount > preview.length;
  const full = useAllAttendees(eventId, goingCount, searching && needsFullList);
  const searchLoading = searching && needsFullList && full.loading;
  const matches = searching ? filterAttendees(needsFullList ? full.attendees : preview, query) : preview;
  const shown = matches.slice(0, PREVIEW);
  const hiddenCount = searching ? matches.length - shown.length : goingCount - preview.length;

  useEffect(() => {
    // Signed-out preview: don't call the attendees RPC (it's authenticated-only
    // and would 401) — the section renders a sign-up prompt instead.
    if (anon) { setLoading(false); return; }
    (async () => {
      try {
        const [res, sent, received] = await Promise.all([
          api.functions.invoke("getEventAttendees", { event_id: eventId, offset: 0, limit: PREVIEW }),
          api.entities.FriendRequest.filter({ sender_email: myEmail }),
          api.entities.FriendRequest.filter({ receiver_email: myEmail, status: "accepted" }),
        ]);
        const d = res.data || {};
        setPreview(d.attendees || []);
        setTeaser(d.preview || []);
        setGoingCount(Number(d.going_count || 0));
        setFriends([
          ...sent.filter((r) => r.status === "accepted").map((r) => ({ email: r.receiver_email, name: r.receiver_name, picture: r.receiver_picture })),
          ...received.map((r) => ({ email: r.sender_email, name: r.sender_name, picture: r.sender_picture })),
        ]);
        setSentSet(new Set(sent.filter((r) => r.status === "pending").map((r) => r.receiver_email)));
      } catch (e) {
        console.error(e);
      } finally {
        setLoading(false);
      }
    })();
  }, [eventId, myEmail]);

  // Guard a double-tap: the DB rejects a duplicate friend request, but the
  // second call would throw unhandled. The sent email was only recorded AFTER
  // the await, so a fast second tap slipped through and the button stayed
  // active. Lock synchronously via a ref, mark sent optimistically, roll back
  // if the insert fails.
  const sendingRef = useRef(new Set());
  async function sendRequest(target) {
    if (sentSet.has(target.email) || sendingRef.current.has(target.email)) return;
    sendingRef.current.add(target.email);
    setSentSet((s) => new Set(s).add(target.email));
    try {
      await api.entities.FriendRequest.create({
        sender_email: me.email,
        sender_name: me.full_name,
        sender_picture: me.profile_picture || "",
        receiver_email: target.email,
        receiver_name: target.full_name,
        receiver_picture: target.profile_picture || "",
        status: "pending",
      });
    } catch {
      setSentSet((s) => {
        const next = new Set(s);
        next.delete(target.email);
        return next;
      });
    } finally {
      sendingRef.current.delete(target.email);
    }
  }

  if (visibility === "none") return null;

  // Signed-out preview: show the section exactly as a signed-in non-attendee
  // would see it, but the locked box prompts sign-up rather than revealing who's
  // going.
  if (anon) {
    // Placeholder faces only: nobody's real name or photo is loaded signed out.
    const blobs = ["from-pink-400 to-violet-500", "from-cyan-300 to-blue-500", "from-amber-300 to-rose-500", "from-emerald-300 to-teal-500", "from-fuchsia-400 to-indigo-500"];
    return (
      <div>
        <div className="flex items-center gap-2 mb-3">
          <Users className="w-4 h-4 text-muted-foreground" />
          <h3 className="font-heading font-semibold text-sm">Who&apos;s Going</h3>
        </div>
        <LockedTeaser title="See who's going" className="rounded-2xl overflow-hidden border border-border/50">
          <div className="bg-secondary/40 px-4 py-5 space-y-3">
            {[0, 1].map((row) => (
              <div key={row} className="flex items-center gap-3">
                <div className="flex -space-x-2">
                  {blobs.map((b, i) => <span key={i} className={`w-9 h-9 rounded-full border-2 border-card bg-gradient-to-br ${b}`} />)}
                </div>
                <div className="flex-1 space-y-1.5">
                  <div className="h-2.5 rounded-full bg-white/20 w-3/4" />
                  <div className="h-2 rounded-full bg-white/10 w-1/2" />
                </div>
              </div>
            ))}
          </div>
        </LockedTeaser>
      </div>
    );
  }

  if (loading) return null;

  // count_only: the RPC's going_count excludes the caller and only counts
  // approved/checked-in/invited entries, so a guest who has just requested a
  // private event (or is the only one approved) gets 0. Show nothing then
  // rather than a "0 going" line.
  if (visibility === "count_only") {
    if (goingCount === 0) return null;
    return (
      <div className="flex items-center gap-2 mb-3">
        <Users className="w-4 h-4 text-muted-foreground" />
        <h3 className="font-heading font-semibold text-sm"><CountUp value={goingCount} /> going</h3>
      </div>
    );
  }

  // show_names, no ticket: the count, up to 3 people going (friends, then
  // friends in common, then past nights together, then anyone), and the rest
  // locked until they get a ticket.
  if (preview.length === 0 && !unlocked && goingCount > 0) {
    return (
      <NoTicketPreview people={teaser} goingCount={goingCount} paid={paid}
        myEmail={myEmail} friends={friends} sentSet={sentSet} onSend={sendRequest} />
    );
  }

  // show_names: the RPC returns names only to attendees/staff. Empty → teaser.
  if (preview.length === 0) {
    if (!unlocked) return null;
    return (
      <div>
        <div className="flex items-center gap-2 mb-3">
          <Users className="w-4 h-4 text-muted-foreground" />
          <h3 className="font-heading font-semibold text-sm">Who's Going</h3>
        </div>
        <div className="bg-secondary/40 rounded-xl px-4 py-3 border border-border/50 flex items-center gap-2">
          <Lock className="w-3.5 h-3.5 text-muted-foreground" />
          <p className="text-xs text-muted-foreground">
            {unlocked ? "No one else is going yet." : "Buy a ticket to see who's going."}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="flex items-center gap-2 mb-3">
        <Users className="w-4 h-4 text-muted-foreground" />
        <h3 className="font-heading font-semibold text-sm">Who's Going (<CountUp value={goingCount} />)</h3>
      </div>

      <AttendeeSearchInput value={query} onChange={setQuery} className="mb-3" />

      {searchLoading ? (
        <div className="flex justify-center py-6"><Loader2 className="w-5 h-5 text-muted-foreground animate-spin" /></div>
      ) : shown.length === 0 ? (
        <p className="text-xs text-muted-foreground text-center py-6">No one going matches "{query.trim()}".</p>
      ) : (
        <AttendeeList attendees={shown} myEmail={myEmail} friends={friends} sentSet={sentSet} onSend={sendRequest} />
      )}

      {!searchLoading && hiddenCount > 0 && (
        <Button variant="outline" className="w-full rounded-xl mt-3 text-sm" onClick={() => setShowAll(true)}>
          {searching ? `View all ${matches.length} matches` : `View all ${goingCount} going`}
        </Button>
      )}

      {showAll && (
        <AttendeesModal
          eventId={eventId}
          myEmail={myEmail}
          friends={friends}
          sentSet={sentSet}
          onSend={sendRequest}
          goingCount={goingCount}
          initialQuery={query}
          onClose={() => setShowAll(false)}
        />
      )}
    </div>
  );
}

function firstName(name) {
  return String(name || "").trim().split(/\s+/)[0] || "";
}

// "Maya, Leo and 212 others are going": friends by name first, then anyone
// the viewer knows; with no one they know, only the number.
function goingLine(people, goingCount) {
  const known = people.filter((p) => p.reason);
  const friends = known.filter((p) => p.reason === "friend");
  const named = (friends.length >= 2 ? friends : known).slice(0, 2).map((p) => firstName(p.name)).filter(Boolean);
  if (named.length === 0) return `${goingCount} ${goingCount === 1 ? "person is" : "people are"} going`;
  const others = goingCount - named.length;
  const who = named.join(named.length === 2 && others === 0 ? " and " : ", ");
  if (others <= 0) return `${who} ${named.length === 1 ? "is" : "are"} going`;
  return `${who} and ${others} other${others === 1 ? "" : "s"} are going`;
}

function NoTicketPreview({ people, goingCount, paid, myEmail, friends, sentSet, onSend }) {
  const more = goingCount - people.length;
  return (
    <div>
      <div className="flex items-center gap-2 mb-3">
        <Users className="w-4 h-4 text-muted-foreground" />
        <h3 className="font-heading font-semibold text-sm">Who's Going (<CountUp value={goingCount} />)</h3>
      </div>
      {people.length > 0 && (
        <>
          <div className="flex items-center gap-3 mb-3">
            <div className="flex -space-x-2">
              {people.map((p) => (
                <span key={p.email} className="rounded-full border-2 border-card">
                  <Avatar src={p.avatar_url} name={p.name || p.email} email={p.email} size="w-9 h-9" textClass="text-xs" />
                </span>
              ))}
            </div>
            <p className="text-xs text-muted-foreground leading-snug">{goingLine(people, goingCount)}</p>
          </div>
          <AttendeeList attendees={people} myEmail={myEmail} friends={friends} sentSet={sentSet} onSend={onSend} />
        </>
      )}
      {more > 0 && (
        <div className="mt-3 bg-secondary/40 rounded-xl px-4 py-3 border border-border/50 flex items-center gap-2">
          <Lock className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
          <p className="text-xs text-muted-foreground">
            {people.length > 0 ? `+${more} more · ` : ""}{paid ? "get a ticket to see everyone" : "join to see everyone"}
          </p>
        </div>
      )}
    </div>
  );
}
