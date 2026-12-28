import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Search, X, Home, Calendar, Gift, Send, Mail, Compass, History, Check } from "lucide-react";
import { api } from "@/api/data";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useNotifications } from "@/hooks/useNotifications";
import { useFriendsData } from "@/hooks/useFriendsData";
import { useDiscoverFeed } from "@/hooks/useDiscoverFeed";
import { friendSuggestionsQuery } from "@/hooks/useFriendSuggestions";
import { useFriendActions } from "@/hooks/useFriendActions";
import { useShareProfile } from "@/hooks/useShareProfile";
import { useToast } from "@/components/ui/use-toast";
import { isNative, pushPermission } from "@/lib/native";
import { splitFeed, daysFromToday, dayLabel, ENTRY_TAG } from "@/lib/social";
import {
  PageHeader, IconButton, SegTabs, SectionHead, EventRow, SlimNote, HeroCard, GradButton, Poster, CARD, GRAD_BTN, TILE_GRID,
} from "@/components/social/parts";
import { NextNightCard, FriendsNudge, HostingCard } from "@/components/social/cards";
import PeopleYouMayKnow from "@/components/social/PeopleYouMayKnow";

// Loaded only when shown: the phone prompt pulls in the phone library
// (~37 KB gzipped) and the profile sheet opens on a tap. Discover itself
// doesn't wait for either.
const PhonePrompt = lazy(() => import("@/components/PhonePrompt"));
const SuggestionProfile = lazy(() => import("@/components/SuggestionProfile"));

// Discover (bottom nav). Three tabs:
//   discover   what's on: your next night, then every upcoming night. Built
//              for a small catalogue: one simple list, and the space under a
//              short list goes to people to add and hosting.
//   invites    every night you're on the list for (?tab=invites)
//   transfers  tickets sent to you, and ones you sent (?tab=transfers)
const TABS = ["discover", "invites", "transfers"];

export default function GuestHub() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = TABS.includes(searchParams.get("tab")) ? searchParams.get("tab") : "discover";
  const setTab = (id) => { setSearchParams({ tab: id }, { replace: true }); window.scrollTo(0, 0); };

  const { data: me } = useCurrentUser();
  const { data: notifs } = useNotifications();
  const counts = notifs?.counts ?? {};
  const feed = useDiscoverFeed();
  const events = useMemo(() => feed.data ?? [], [feed.data]);
  const split = useMemo(() => splitFeed(events), [events]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const canSearch = tab === "discover" && split.discover.length > 3;

  const dashboard = useQuery({
    queryKey: ["guestDashboard"],
    queryFn: async () => (await api.functions.invoke("getGuestDashboard")).data,
    enabled: !!me && tab !== "discover",
    staleTime: 60 * 1000,
  });

  const withFriends = split.discover.filter((it) => it.friends?.length).length;
  const sub = tab === "invites" ? "Every night you're on the list for"
    : tab === "transfers" ? "Tickets sent to you, and ones you've sent"
      : feed.isLoading ? " "
        : split.upcoming.length
          ? `${split.upcoming.length} night${split.upcoming.length === 1 ? "" : "s"} coming up${withFriends ? ` · ${withFriends} with friends` : ""}`
          : "Nothing listed right now";

  return (
    <div className="relative max-w-lg mx-auto pb-8 lg:max-w-[1180px] lg:px-10 lg:pt-6 lg:pb-16">
      <Glows />
      <div className="relative px-[18px] lg:px-0">
        <PageHeader title="Discover" sub={sub}>
          {canSearch && (
            <IconButton label={searchOpen ? "Close search" : "Search events"} onClick={() => { setSearchOpen((o) => !o); setQuery(""); }}>
              {searchOpen ? <X className="w-[18px] h-[18px]" /> : <Search className="w-[18px] h-[18px]" />}
            </IconButton>
          )}
          <Link to="/" aria-label="Home" className="w-[42px] h-[42px] rounded-full grid place-items-center bg-secondary/80 border border-border active:scale-95 transition-transform lg:hidden">
            <Home className="w-[18px] h-[18px]" />
          </Link>
        </PageHeader>

        <SegTabs className="mt-4 lg:mt-6 lg:max-w-[440px]" value={tab} onChange={(id) => { setSearchOpen(false); setQuery(""); setTab(id); }}
          tabs={[
            { id: "discover", label: "Discover" },
            { id: "invites", label: "Invites", badge: counts.eventInvites || 0 },
            { id: "transfers", label: "Transfers", badge: counts.transfers || 0 },
          ]} />

        {tab === "discover" && (
          <DiscoverTab feed={feed} split={split} searchOpen={searchOpen && canSearch} query={query} setQuery={setQuery}
            onShowInvites={() => setTab("invites")} />
        )}
        {tab === "invites" && <InvitesTab dashboard={dashboard} events={events} me={me} onDiscover={() => setTab("discover")} />}
        {tab === "transfers" && <TransfersTab dashboard={dashboard} events={events} />}
      </div>
    </div>
  );
}

function Glows() {
  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 h-[480px] overflow-hidden" aria-hidden="true">
      <div className="absolute w-[420px] h-[420px] -top-[160px] -left-[170px] rounded-full bg-[radial-gradient(circle,hsl(270_90%_65%/0.4),transparent_65%)] animate-blob motion-reduce:animate-none" />
      <div className="absolute w-[380px] h-[380px] top-[40px] -right-[200px] rounded-full bg-[radial-gradient(circle,hsl(320_90%_62%/0.24),transparent_65%)] animate-blob-reverse motion-reduce:animate-none" />
    </div>
  );
}

function RowsSkeleton({ count = 3 }) {
  return (
    <div className="mt-6 space-y-2.5" aria-label="Loading">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className={`flex gap-3.5 p-2.5 ${CARD}`}>
          <div className="w-24 h-[120px] rounded-[13px] bg-secondary animate-pulse motion-reduce:animate-none" />
          <div className="flex-1 pt-1 space-y-2">
            <div className="h-2.5 w-24 rounded bg-secondary animate-pulse motion-reduce:animate-none" />
            <div className="h-4 w-40 rounded bg-secondary animate-pulse motion-reduce:animate-none" />
            <div className="h-3 w-28 rounded bg-secondary animate-pulse motion-reduce:animate-none" />
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Discover tab
// ---------------------------------------------------------------------------
function DiscoverTab({ feed, split, searchOpen, query, setQuery, onShowInvites }) {
  const { data: fd } = useFriendsData();
  const friends = fd?.friends ?? [];
  const sentSet = fd?.sentSet ?? new Set();
  const { sendRequest, busy } = useFriendActions();
  const share = useShareProfile();
  const [viewing, setViewing] = useState(null);
  const [alertsOn, setAlertsOn] = useState(false);
  // People you may know shows under the nights, so it used to ask only once
  // the nights had loaded. Ask now, alongside them (one shared cache).
  const queryClient = useQueryClient();
  useEffect(() => {
    queryClient.prefetchInfiniteQuery(friendSuggestionsQuery()).catch(() => {});
  }, [queryClient]);
  useEffect(() => {
    if (!isNative()) return;
    pushPermission().then((p) => setAlertsOn(p === "granted")).catch(() => {});
  }, []);

  const term = searchOpen ? query.trim().toLowerCase() : "";
  const { next, discover, listed } = split;
  const list = term
    ? discover.filter((it) => `${it.event.title} ${it.event.venue_name || ""}`.toLowerCase().includes(term))
    : listed;
  const moreBooked = split.upcoming.filter((it) => it.holdsTicket && it !== next).length;
  const short = discover.length <= 3;
  const noFriends = fd && !friends.length;
  const people = { sentSet, onAdd: sendRequest, onOpen: setViewing, busy };

  let body;
  if (feed.isLoading) {
    body = <RowsSkeleton />;
  } else if (feed.isError) {
    body = (
      <div className={`${CARD} mt-6 p-4 text-center`}>
        <p className="text-sm text-muted-foreground">Couldn't load what's on.</p>
        <button type="button" onClick={() => feed.refetch()} className="mt-2 text-sm font-semibold text-[hsl(270_90%_75%)]">Try again</button>
      </div>
    );
  } else if (!discover.length && !next) {
    body = (
      <>
        <HeroCard icon={Calendar} title="New nights are on the way"
          text={alertsOn
            ? "Nothing's listed right now. We'll send you a push the moment a night goes live."
            : "Nothing's listed right now. New nights get added every week, so check back soon."} />
        <HostingCard />
        {noFriends
          ? <FriendsNudge {...people} onShare={share} />
          : <PeopleYouMayKnow {...people} limit={3} title="People you may know" seeAllTo="/friends" className="mt-7" />}
        <PastEvents />
      </>
    );
  } else {
    body = (
      <>
        {next && !term && <NextNightCard item={next} moreCount={moreBooked} onSeeAll={onShowInvites} />}
        {(list.length > 0 || term) && (
          <section className="mt-7">
            <SectionHead title={term ? "Results" : next ? "Also on" : "What's on"} />
            {list.length ? (
              <div className={TILE_GRID}>{list.map((it) => <EventRow tile key={it.event.id} item={it} tag={it.holdsTicket ? ENTRY_TAG[it.myStatus] : null} />)}</div>
            ) : (
              <div className="py-8 text-center">
                <p className="text-sm font-semibold">Nothing matches “{query.trim()}”</p>
                <p className="text-[12.5px] text-muted-foreground mt-1">Try the venue or part of the event name.</p>
              </div>
            )}
          </section>
        )}
        {!term && (
          <>
            <p className="mt-4 text-center text-[12.5px] text-muted-foreground px-4">
              {short
                ? `That's everything for now. ${alertsOn ? "We'll send you a push when a new night goes live." : "New nights get added every week."}`
                : "That's everything coming up."}
            </p>
            {/* Computer: these sit side by side under the grid. */}
            <div className="lg:grid lg:grid-cols-2 lg:gap-x-6 lg:items-start lg:mt-4">
              {noFriends && <FriendsNudge {...people} onShare={share} />}
              <HostingCard />
              {short && !noFriends && (
                <PeopleYouMayKnow {...people} limit={3} title="People you may know" seeAllTo="/friends" className="mt-7 lg:mt-4" />
              )}
            </div>
            <PastEvents />
          </>
        )}
      </>
    );
  }

  return (
    <>
      {searchOpen && (
        <label className="mt-4 flex items-center gap-2.5 h-12 px-4 lg:max-w-[440px] rounded-2xl bg-secondary/80 border border-border focus-within:border-[hsl(270_90%_65%/0.6)]">
          <Search className="w-4 h-4 text-muted-foreground shrink-0" />
          <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search events or venues"
            className="flex-1 min-w-0 bg-transparent text-[16px] outline-none placeholder:text-muted-foreground" />
        </label>
      )}
      {body}
      {viewing && (
        <Suspense fallback={null}>
          <SuggestionProfile user={viewing} myEmail={fd?.me?.email} myFriends={friends}
            sent={sentSet.has(viewing.email)} onSend={() => { sendRequest(viewing); setViewing(null); }}
            onClose={() => setViewing(null)} />
        </Suspense>
      )}
    </>
  );
}

// Past nights on Discover, behind a quiet button (loaded only when opened).
function PastEvents() {
  const [open, setOpen] = useState(false);
  const past = useQuery({
    queryKey: ["discoverPast"],
    queryFn: async () => {
      const all = await api.entities.Event.filter({ status: "published" }, "-date");
      return all.filter((e) => (e.is_public || e.discoverable) && (daysFromToday(e.date) ?? 0) < 0);
    },
    enabled: open,
    staleTime: 5 * 60 * 1000,
  });
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="mt-6 w-full inline-flex items-center justify-center gap-1.5 text-[13px] text-muted-foreground">
        <History className="w-3.5 h-3.5" /> Past events
      </button>
    );
  }
  return (
    <section className="mt-7">
      <SectionHead title="Past events" aside={<button type="button" onClick={() => setOpen(false)} className="text-[13px] font-semibold text-[hsl(270_90%_75%)]">Hide</button>} />
      {past.isLoading ? <RowsSkeleton count={2} />
        : past.data?.length ? <div className={TILE_GRID}>{past.data.map((e) => <EventRow tile key={e.id} item={{ event: e }} showPrice={false} />)}</div>
          : <SlimNote icon={History} text="No past events yet." />}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Invites tab: every night you're on the list for.
// ---------------------------------------------------------------------------
function InvitesTab({ dashboard, events, me, onDiscover }) {
  const queryClient = useQueryClient();
  const [showPast, setShowPast] = useState(false);
  const byId = useMemo(() => new Map(events.map((it) => [it.event.id, it])), [events]);
  const entries = dashboard.data?.inviteEvents ?? [];
  const upcoming = entries.filter((e) => (daysFromToday(e.date) ?? -1) >= 0)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.start_time || "").localeCompare(String(b.start_time || "")));
  const past = entries.filter((e) => (daysFromToday(e.date) ?? 0) < 0)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const row = (e) => {
    const fromFeed = byId.get(e.id);
    return <EventRow tile key={e.id} item={fromFeed ?? { event: e }} tag={ENTRY_TAG[e.guestStatus] ?? null} showPrice={false} />;
  };

  return (
    <>
      {!me?.phone && (
        <div className="mt-4">
          <Suspense fallback={null}>
            <PhonePrompt onSaved={() => { queryClient.invalidateQueries({ queryKey: ["currentUser"] }); queryClient.invalidateQueries({ queryKey: ["guestDashboard"] }); }} />
          </Suspense>
        </div>
      )}
      {dashboard.isLoading ? <RowsSkeleton count={2} />
        : dashboard.isError ? (
          <div className={`${CARD} mt-6 p-4 text-center`}>
            <p className="text-sm text-muted-foreground">Couldn't load your invites.</p>
            <button type="button" onClick={() => dashboard.refetch()} className="mt-2 text-sm font-semibold text-[hsl(270_90%_75%)]">Try again</button>
          </div>
        ) : !entries.length ? (
          <HeroCard icon={Mail} title="No invites yet"
            text="When a host puts you on a list, or you get a ticket, it shows up here with your pass.">
            <GradButton onClick={onDiscover}><Compass className="w-4 h-4" /> See what's on</GradButton>
          </HeroCard>
        ) : (
          <>
            <section className="mt-6">
              {upcoming.length ? <div className={TILE_GRID}>{upcoming.map(row)}</div>
                : <SlimNote icon={Calendar} text="Nothing coming up right now." action="See what's on" onAction={onDiscover} />}
            </section>
            {past.length > 0 && (showPast ? (
              <section className="mt-7">
                <SectionHead title="Past nights" aside={<button type="button" onClick={() => setShowPast(false)} className="text-[13px] font-semibold text-[hsl(270_90%_75%)]">Hide</button>} />
                <div className={TILE_GRID}>{past.map(row)}</div>
              </section>
            ) : (
              <button type="button" onClick={() => setShowPast(true)} className="mt-5 w-full inline-flex items-center justify-center gap-1.5 text-[13px] text-muted-foreground">
                <History className="w-3.5 h-3.5" /> Past nights ({past.length})
              </button>
            ))}
          </>
        )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Transfers tab
// ---------------------------------------------------------------------------
function TransfersTab({ dashboard, events }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [busyId, setBusyId] = useState(null);
  const byId = useMemo(() => new Map(events.map((it) => [it.event.id, it.event])), [events]);
  const incoming = dashboard.data?.transfers?.incoming ?? [];
  const outgoing = dashboard.data?.transfers?.outgoing ?? [];

  function refresh() {
    queryClient.invalidateQueries({ queryKey: ["guestDashboard"] });
    queryClient.invalidateQueries({ queryKey: ["notifications"] });
    queryClient.invalidateQueries({ queryKey: ["discoverFeed"] });
  }
  async function run(t, fn, ok) {
    setBusyId(t.id);
    try { await fn(); toast({ title: ok }); refresh(); } catch (e) {
      toast({ title: "Something went wrong", description: e?.message, variant: "destructive" });
    }
    setBusyId(null);
  }
  const accept = (t) => run(t, async () => {
    const res = await api.functions.invoke("acceptTicketTransfer", { transfer_id: t.id });
    if (res.data?.error) throw new Error(res.data.error);
  }, "Ticket accepted · it's in your invites");
  const decline = (t) => run(t, () => api.entities.TicketTransfer.update(t.id, { status: "declined" }), "Transfer declined");
  const cancel = (t) => run(t, () => api.entities.TicketTransfer.update(t.id, { status: "cancelled", cancelled_at: new Date().toISOString() }), "Transfer cancelled");

  if (dashboard.isLoading) return <RowsSkeleton count={2} />;
  if (dashboard.isError) {
    return (
      <div className={`${CARD} mt-6 p-4 text-center`}>
        <p className="text-sm text-muted-foreground">Couldn't load your transfers.</p>
        <button type="button" onClick={() => dashboard.refetch()} className="mt-2 text-sm font-semibold text-[hsl(270_90%_75%)]">Try again</button>
      </div>
    );
  }

  const thumb = (t, Icon) => {
    const ev = byId.get(t.event_id);
    return (
      <span className="relative shrink-0">
        {ev ? <Poster event={ev} className="w-12 h-12 rounded-xl" /> : <span className="block w-12 h-12 rounded-xl bg-gradient-to-br from-violet-700 to-slate-900" />}
        <span className="absolute -bottom-1 -right-1 w-[22px] h-[22px] rounded-full grid place-items-center border-2 border-background bg-[hsl(270_90%_60%)] text-white">
          <Icon className="w-3 h-3" />
        </span>
      </span>
    );
  };
  const when = (t) => { const ev = byId.get(t.event_id); return ev ? ` · ${dayLabel(ev.date)}` : ""; };

  return (
    <div className="lg:max-w-3xl">
      <section className="mt-6">
        <SectionHead title="Sent to you" count={incoming.length} />
        {incoming.length ? (
          <div className="space-y-2.5">
            {incoming.map((t) => (
              <div key={t.id} className="flex items-center gap-3 p-3 rounded-[18px] border border-[hsl(270_90%_65%/0.35)] bg-[linear-gradient(120deg,hsl(270_90%_65%/0.12),hsl(320_90%_62%/0.06)),hsl(240_15%_5%/0.85)]">
                {thumb(t, Gift)}
                <span className="flex-1 min-w-0">
                  <span className="block text-[14px] font-semibold leading-snug">{String(t.sender_name || t.sender_email || "Someone").split(" ")[0]} sent you a ticket</span>
                  <span className="block text-[12px] text-muted-foreground mt-0.5 truncate">{t.event_title || "Ticket"}{when(t)}</span>
                </span>
                <button type="button" disabled={busyId === t.id} onClick={() => accept(t)}
                  className={`h-[34px] px-3.5 rounded-xl text-[13px] font-semibold inline-flex items-center gap-1 shrink-0 disabled:opacity-60 ${GRAD_BTN}`}>
                  <Check className="w-3.5 h-3.5" /> Accept
                </button>
                <button type="button" disabled={busyId === t.id} onClick={() => decline(t)} aria-label="Decline"
                  className="w-[34px] h-[34px] rounded-xl grid place-items-center bg-secondary border border-border shrink-0 disabled:opacity-60">
                  <X className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
        ) : <SlimNote icon={Gift} text="No tickets waiting for you." />}
      </section>

      <section className="mt-7">
        <SectionHead title="Sent by you" />
        {outgoing.length ? (
          <div className="space-y-2.5">
            {outgoing.map((t) => (
              <div key={t.id} className={`flex items-center gap-3 p-3 ${CARD}`}>
                {thumb(t, Send)}
                <span className="flex-1 min-w-0">
                  <span className="block text-[14px] font-semibold truncate">{t.event_title || "Ticket"}</span>
                  <span className="block text-[12px] text-muted-foreground mt-0.5 truncate">To {t.recipient_name || t.recipient_email} · waiting</span>
                </span>
                <button type="button" disabled={busyId === t.id} onClick={() => cancel(t)}
                  className="h-[34px] px-3.5 rounded-xl text-[13px] font-semibold bg-secondary border border-border shrink-0 disabled:opacity-60">
                  Cancel
                </button>
              </div>
            ))}
          </div>
        ) : <SlimNote icon={Send} text="You can send a ticket to a friend from its pass." />}
      </section>
    </div>
  );
}
