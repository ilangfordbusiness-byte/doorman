import { Suspense, lazy, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { Search, X, Home, Users, Calendar, Share, Check, ChevronRight, UserPlus, Loader2 } from "lucide-react";
import { api } from "@/api/data";
import { useNotifications } from "@/hooks/useNotifications";
import { useFriendsData } from "@/hooks/useFriendsData";
import { useDiscoverFeed } from "@/hooks/useDiscoverFeed";
import { useFriendActions } from "@/hooks/useFriendActions";
import { useShareProfile } from "@/hooks/useShareProfile";
import { splitFeed, friendNextNights } from "@/lib/social";
import Avatar from "@/components/Avatar";
import DoorListInvitesSection from "@/components/DoorListInvitesSection";
import {
  PageHeader, IconButton, SegTabs, SectionHead, EventRow, SlimNote, HeroCard, GradButton, DarkButton, CARD, GRAD_BTN,
} from "@/components/social/parts";
import { FeaturedNight, RecentRow } from "@/components/social/cards";
import PeopleYouMayKnow from "@/components/social/PeopleYouMayKnow";

// Loaded when opened (a tap or the search button), so Activity itself doesn't
// wait for them: the profile sheets bring in moment (61 KB) for their list of
// nights in common.
const FriendProfile = lazy(() => import("@/components/FriendProfile"));
const SuggestionProfile = lazy(() => import("@/components/SuggestionProfile"));
const FriendsSearch = lazy(() => import("@/components/FriendsSearch"));

// Activity (bottom nav). Three tabs:
//   activity  friend requests, then upcoming nights your friends (or people
//             you may know) are going to, then a long list of people you may
//             know, then a little recent activity
//   requests  every friend request waiting for you, and the ones you sent
//   friends   your friends and the next night each is going to
// Old links keep working: ?tab=requests and ?tab=friends open those tabs,
// ?tab=search opens the people search, ?tab=suggestions opens Activity.
const TABS = ["activity", "requests", "friends"];
const AVATAR_BG = "bg-[linear-gradient(140deg,hsl(270_70%_45%),hsl(320_70%_45%))]";

export default function Friends() {
  const [searchParams, setSearchParams] = useSearchParams();
  const raw = searchParams.get("tab");
  const tab = TABS.includes(raw) ? raw : "activity";
  const [searchOpen, setSearchOpen] = useState(raw === "search");
  const setTab = (id) => { setSearchParams({ tab: id }, { replace: true }); window.scrollTo(0, 0); };

  const { data: notifs } = useNotifications();
  const { data: fd, isLoading } = useFriendsData();
  const friends = fd?.friends ?? [];
  const requests = fd?.requests ?? [];
  const sent = fd?.sent ?? [];
  const sentSet = fd?.sentSet ?? new Set();
  const actions = useFriendActions();
  const share = useShareProfile();
  const feed = useDiscoverFeed();

  const [viewingFriend, setViewingFriend] = useState(null);
  const [viewingSuggestion, setViewingSuggestion] = useState(null);
  const [viewingRequest, setViewingRequest] = useState(null);

  const sub = isLoading ? " "
    : friends.length ? `You and ${friends.length} friend${friends.length === 1 ? "" : "s"}`
      : "Your friends' nights, all in one place";

  return (
    <div className="relative max-w-lg mx-auto pb-8 lg:max-w-[1180px] lg:px-10 lg:pt-6 lg:pb-16">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-[480px] overflow-hidden" aria-hidden="true">
        <div className="absolute w-[420px] h-[420px] -top-[160px] -left-[170px] rounded-full bg-[radial-gradient(circle,hsl(270_90%_65%/0.4),transparent_65%)] animate-blob motion-reduce:animate-none" />
        <div className="absolute w-[380px] h-[380px] top-[40px] -right-[200px] rounded-full bg-[radial-gradient(circle,hsl(320_90%_62%/0.24),transparent_65%)] animate-blob-reverse motion-reduce:animate-none" />
      </div>
      <div className="relative px-[18px] lg:px-0">
        <PageHeader title="Activity" sub={sub}>
          <IconButton label={searchOpen ? "Close search" : "Find people"} onClick={() => setSearchOpen((o) => !o)}>
            {searchOpen ? <X className="w-[18px] h-[18px]" /> : <Search className="w-[18px] h-[18px]" />}
          </IconButton>
          <Link to="/" aria-label="Home" className="w-[42px] h-[42px] rounded-full grid place-items-center bg-secondary/80 border border-border active:scale-95 transition-transform lg:hidden">
            <Home className="w-[18px] h-[18px]" />
          </Link>
        </PageHeader>

        <SegTabs className="mt-4 lg:mt-6 lg:max-w-[440px]" value={tab} onChange={setTab}
          tabs={[
            { id: "activity", label: "Activity" },
            { id: "requests", label: "Requests", badge: requests.length },
            { id: "friends", label: "Friends", count: friends.length },
          ]} />

        {searchOpen && (
          <div className="mt-4 lg:max-w-3xl">
            <Suspense fallback={null}>
              <FriendsSearch me={fd?.me} friendEmails={new Set(friends.map((f) => f.email))} friends={friends}
                sentSet={sentSet} onSend={actions.sendRequest} />
            </Suspense>
          </div>
        )}

        {tab === "activity" && (
          <ActivityTab
            loading={isLoading} friends={friends} requests={requests} sentSet={sentSet} feed={feed} actions={actions}
            doorListInvites={notifs?.doorListInvites ?? []} onShare={share}
            onSeeRequests={() => setTab("requests")}
            onOpenRequest={setViewingRequest} onOpenPerson={setViewingSuggestion} onOpenFriend={setViewingFriend} />
        )}
        {tab === "requests" && (
          <RequestsTab requests={requests} sent={sent} actions={actions}
            onOpenRequest={setViewingRequest} onFindPeople={() => setTab("activity")} />
        )}
        {tab === "friends" && (
          <FriendsTab loading={isLoading} friends={friends} events={feed.data ?? []}
            onOpen={setViewingFriend} onFindPeople={() => setTab("activity")} onShare={share} />
        )}
      </div>

      <Suspense fallback={null}>
        {viewingFriend && (
          <FriendProfile friend={viewingFriend} myEmail={fd?.me?.email} myFriends={friends} onClose={() => setViewingFriend(null)} />
        )}
        {viewingSuggestion && (
          <SuggestionProfile user={viewingSuggestion} myEmail={fd?.me?.email} myFriends={friends}
            sent={sentSet.has(viewingSuggestion.email)}
            onSend={() => { actions.sendRequest(viewingSuggestion); setViewingSuggestion(null); }}
            onClose={() => setViewingSuggestion(null)} />
        )}
        {viewingRequest && (
          <SuggestionProfile
            user={{ email: viewingRequest.sender_email, full_name: viewingRequest.sender_name, profile_picture: viewingRequest.sender_picture }}
            myEmail={fd?.me?.email} myFriends={friends} onClose={() => setViewingRequest(null)}
            footer={
              <div className="flex gap-2">
                <DarkButton className="flex-1" onClick={() => { actions.respond(viewingRequest, "declined"); setViewingRequest(null); }}>
                  <X className="w-4 h-4" /> Decline
                </DarkButton>
                <GradButton className="flex-1" onClick={() => { actions.respond(viewingRequest, "accepted"); setViewingRequest(null); }}>
                  <Check className="w-4 h-4" /> Accept
                </GradButton>
              </div>
            } />
        )}
      </Suspense>
    </div>
  );
}

// One incoming request: tap the person to see their profile.
function RequestRow({ req, actions, onOpen }) {
  const busy = actions.busy.has(req.id);
  return (
    <div className="flex items-center gap-3 px-3 py-2.5 [&+&]:border-t [&+&]:border-[hsl(240_10%_12%)]">
      <button type="button" onClick={() => onOpen(req)} className="flex items-center gap-3 flex-1 min-w-0 text-left">
        <Avatar src={req.sender_picture} name={req.sender_name || req.sender_email} email={req.sender_email} size="w-11 h-11"
          textClass="text-[15px] font-bold text-white" className={AVATAR_BG} />
        <span className="flex-1 min-w-0">
          <span className="block text-[14.5px] font-semibold truncate">{req.sender_name || req.sender_email}</span>
          <span className="block text-[12px] text-muted-foreground mt-0.5">Wants to be friends</span>
        </span>
      </button>
      <button type="button" disabled={busy} onClick={() => actions.respond(req, "accepted")}
        className={`h-[34px] px-3.5 rounded-xl text-[13px] font-semibold shrink-0 disabled:opacity-60 active:scale-95 transition-transform ${GRAD_BTN}`}>
        Accept
      </button>
      <button type="button" disabled={busy} onClick={() => actions.respond(req, "declined")} aria-label={`Decline ${req.sender_name || "request"}`}
        className="w-[34px] h-[34px] rounded-xl grid place-items-center bg-secondary border border-border shrink-0 disabled:opacity-60">
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Activity tab
// ---------------------------------------------------------------------------
function ActivityTab({ loading, friends, requests, sentSet, feed, actions, doorListInvites, onShare, onSeeRequests, onOpenRequest, onOpenPerson, onOpenFriend }) {
  const nights = useMemo(() => splitFeed(feed.data ?? []).nights, [feed.data]);
  const [featured, ...more] = nights;
  const people = { sentSet, onAdd: actions.sendRequest, onOpen: onOpenPerson, busy: actions.busy };

  return (
    // Computer: nights on the left, people on the right.
    <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:gap-10 lg:items-start">
      <div className="min-w-0">
      <DoorListInvitesSection invites={doorListInvites} className="mt-5" />

      {requests.length > 0 && (
        <section className="mt-6">
          <SectionHead title="Friend requests" count={requests.length} />
          <div className={`${CARD} overflow-hidden`}>
            {requests.slice(0, 3).map((req) => <RequestRow key={req.id} req={req} actions={actions} onOpen={onOpenRequest} />)}
            {requests.length > 3 && (
              <button type="button" onClick={onSeeRequests}
                className="w-full py-3.5 border-t border-[hsl(240_10%_12%)] text-[13px] font-semibold text-[hsl(270_90%_75%)]">
                See all {requests.length} requests
              </button>
            )}
          </div>
        </section>
      )}

      {!loading && !friends.length && !requests.length && (
        <HeroCard icon={Users} title="Find the people you go out with"
          text="When you're friends on DoorMan you'll see the nights they're going to, and they'll see yours.">
          <DarkButton onClick={onShare}><Share className="w-4 h-4" /> Share my profile link</DarkButton>
        </HeroCard>
      )}

      {featured ? (
        <section className="mt-7">
          <SectionHead title="Nights coming up"
            aside={<span className="text-[13px] text-muted-foreground">{featured.friends?.length ? "with your friends" : "with people you may know"}</span>} />
          <FeaturedNight item={featured} />
          {more.length > 0 && (
            <div className="space-y-2.5 mt-2.5 lg:space-y-0 lg:grid lg:grid-cols-2 xl:grid-cols-3 lg:gap-5 lg:mt-5">
              {more.map((it) => <EventRow tile key={it.event.id} item={it} showPrice={false} />)}
            </div>
          )}
        </section>
      ) : friends.length > 0 && !feed.isLoading ? (
        <section className="mt-7">
          <SectionHead title="Nights coming up" />
          <SlimNote icon={Calendar} text="None of your friends have a ticket yet." action="See what's on" to="/guest?tab=discover" />
        </section>
      ) : null}

      </div>

      <div className="min-w-0 lg:sticky lg:top-6">
        <PeopleYouMayKnow {...people} title="People you may know" className="mt-7" />
        <Recent onOpenProfile={onOpenFriend} />
      </div>
    </div>
  );
}

// A little recent activity (friends hosting, new friendships). Friends going
// to nights are already in "Nights coming up", so they're not repeated here.
function Recent({ onOpenProfile }) {
  const [all, setAll] = useState(false);
  const feed = useQuery({
    queryKey: ["activityFeed"],
    queryFn: async () => (await api.functions.invoke("getActivityFeed", { offset: 0, limit: 30 })).data?.items ?? [],
    staleTime: 60 * 1000,
  });
  const items = (feed.data ?? []).filter((it) => it.type !== "friend_going");
  if (!items.length) return null;
  const shown = all ? items : items.slice(0, 4);
  return (
    <section className="mt-7">
      <SectionHead title="Recent" />
      <div>{shown.map((it, i) => <RecentRow key={`${it.type}-${it.ts}-${i}`} item={it} onOpenProfile={onOpenProfile} />)}</div>
      {items.length > shown.length && (
        <button type="button" onClick={() => setAll(true)} className="mt-1 w-full py-2 text-[13px] font-semibold text-[hsl(270_90%_75%)]">
          Show more
        </button>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Requests tab
// ---------------------------------------------------------------------------
function RequestsTab({ requests, sent, actions, onOpenRequest, onFindPeople }) {
  return (
    <div className="lg:max-w-3xl">
      <section className="mt-6">
        <SectionHead title="Waiting for you" count={requests.length} />
        {requests.length ? (
          <div className={`${CARD} overflow-hidden`}>
            {requests.map((req) => <RequestRow key={req.id} req={req} actions={actions} onOpen={onOpenRequest} />)}
          </div>
        ) : (
          <SlimNote icon={UserPlus} text="No friend requests right now." action="Find people" onAction={onFindPeople} />
        )}
      </section>
      {sent.length > 0 && (
        <section className="mt-7">
          <SectionHead title="Sent by you" />
          <div className={`${CARD} overflow-hidden`}>
            {sent.map((r) => (
              <div key={r.id} className="flex items-center gap-3 px-3 py-2.5 [&+&]:border-t [&+&]:border-[hsl(240_10%_12%)]">
                <Avatar src={r.receiver_picture} name={r.receiver_name || r.receiver_email} email={r.receiver_email} size="w-11 h-11"
                  textClass="text-[15px] font-bold text-white" className={AVATAR_BG} />
                <span className="flex-1 min-w-0">
                  <span className="block text-[14.5px] font-semibold truncate">{r.receiver_name || r.receiver_email}</span>
                  <span className="block text-[12px] text-muted-foreground mt-0.5">Request sent</span>
                </span>
                <button type="button" disabled={actions.busy.has(r.id)} onClick={() => actions.cancelRequest(r)}
                  className="h-[34px] px-3.5 rounded-xl text-[13px] font-semibold bg-secondary border border-border shrink-0 disabled:opacity-60 inline-flex items-center gap-1.5">
                  {actions.busy.has(r.id) && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Cancel
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Friends tab
// ---------------------------------------------------------------------------
function FriendsTab({ loading, friends, events, onOpen, onFindPeople, onShare }) {
  const next = useMemo(() => friendNextNights(events), [events]);
  if (loading) return null;
  if (!friends.length) {
    return (
      <HeroCard icon={Users} title="No friends yet" text="Add people from Activity, or share your profile link so they can add you.">
        <GradButton onClick={onFindPeople}><UserPlus className="w-4 h-4" /> Find people</GradButton>
        <DarkButton onClick={onShare}><Share className="w-4 h-4" /> Share my link</DarkButton>
      </HeroCard>
    );
  }
  const sorted = [...friends].sort((a, b) => String(a.name || a.email).localeCompare(String(b.name || b.email)));
  return (
    <section className="mt-6 lg:max-w-3xl">
      <div className={`${CARD} overflow-hidden`}>
        {sorted.map((f) => {
          const ev = next.get(String(f.email || "").toLowerCase());
          return (
            <button key={f.email} type="button" onClick={() => onOpen(f)}
              className="w-full flex items-center gap-3 px-3 py-2.5 text-left [&+&]:border-t [&+&]:border-[hsl(240_10%_12%)] active:bg-secondary/40">
              <Avatar src={f.picture} name={f.name || f.email} email={f.email} size="w-11 h-11" textClass="text-[15px] font-bold text-white" className={AVATAR_BG} />
              <span className="flex-1 min-w-0">
                <span className="block text-[14.5px] font-semibold truncate">{f.name || f.email}</span>
                <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground mt-0.5 min-w-0">
                  {ev ? (
                    <>
                      <span className="w-1.5 h-1.5 rounded-full bg-[hsl(160_70%_50%)] shrink-0" />
                      <span className="truncate">Going to {ev.title}</span>
                    </>
                  ) : <span>Friend</span>}
                </span>
              </span>
              <ChevronRight className="w-4 h-4 text-[hsl(240_8%_40%)] shrink-0" />
            </button>
          );
        })}
      </div>
    </section>
  );
}
