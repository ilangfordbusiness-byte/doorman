import { Link } from "react-router-dom";
import { QrCode, ChevronRight, Check, Ticket, Users, Share, Sparkles, UserPlus } from "lucide-react";
import Avatar from "@/components/Avatar";
import { time12 } from "@/lib/eventDates";
import { daysFromToday, dayLabel, friendsLine, goingSentence, mayKnowLine, timeAgo } from "@/lib/social";
import { Poster, Faces, DarkButton, GradButton } from "./parts";
import PeopleYouMayKnow from "./PeopleYouMayKnow";

// Discover: the soonest night you hold a ticket for, with your pass one tap away.
export function NextNightCard({ item, moreCount = 0, onSeeAll }) {
  const e = item.event;
  const tonight = daysFromToday(e.date) === 0;
  const friends = item.friends || [];
  const mayKnow = item.mayKnow || [];
  const when = tonight ? e.venue_name : [dayLabel(e.date), time12(e.start_time), e.venue_name].filter(Boolean).join(" · ");
  return (
    <div className="mt-4 lg:max-w-[760px]">
      <div className={`relative rounded-[24px] p-[1.5px] ${tonight
        ? "bg-[linear-gradient(140deg,hsl(160_70%_50%),hsl(190_90%_60%)_45%,hsl(270_90%_65%))] shadow-[0_0_34px_-6px_hsl(160_70%_50%/0.55)]"
        : "bg-[linear-gradient(140deg,hsl(270_90%_65%),hsl(320_90%_62%)_55%,hsl(190_90%_60%))] shadow-[0_0_34px_-8px_hsl(270_90%_65%/0.6)]"}`}>
        <div className="relative overflow-hidden rounded-[22.5px] bg-[hsl(240_15%_5%)] p-3.5">
          <Poster event={e} className="!absolute inset-0 scale-125 blur-2xl opacity-35" />
          <div className="relative flex gap-3.5">
            <Link to={`/event/${e.id}`} className="shrink-0">
              <Poster event={e} className="w-[104px] h-[130px] rounded-2xl border border-white/10" />
            </Link>
            <div className="flex-1 min-w-0 flex flex-col">
              <Link to={`/event/${e.id}`} className="block min-w-0">
                {tonight ? (
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-bold tracking-[0.1em] uppercase text-[hsl(160_70%_55%)]">
                    <span className="w-[7px] h-[7px] rounded-full bg-[hsl(160_70%_50%)] shadow-[0_0_0_4px_hsl(160_70%_45%/0.2)] animate-pulse motion-reduce:animate-none" />
                    Tonight{e.start_time ? ` · doors ${time12(e.start_time)}` : ""}
                  </span>
                ) : (
                  <span className="text-[11px] font-bold tracking-[0.1em] uppercase text-[hsl(270_90%_78%)]">Your next night</span>
                )}
                <h3 className="font-heading font-bold text-[20px] leading-[1.15] mt-1 line-clamp-2 break-words">{e.title}</h3>
                {when && <p className="text-[12.5px] text-[hsl(240_10%_75%)] mt-1 line-clamp-2">{when}</p>}
              </Link>
              {friends.length > 0 && (
                <div className="flex items-center gap-1.5 mt-2 text-[12px] font-semibold text-[hsl(240_10%_88%)] min-w-0">
                  <Faces people={friends} /><span className="truncate">{friendsLine(friends)}</span>
                </div>
              )}
              {mayKnow.length > 0 && (
                <Link to="/friends" className="flex items-center gap-1.5 mt-1.5 text-[12px] font-semibold text-[hsl(270_90%_80%)] min-w-0">
                  <Faces people={mayKnow} /><span className="leading-snug">{mayKnowLine(mayKnow.length, { verb: true })}</span>
                  <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                </Link>
              )}
            </div>
          </div>
          <Link to={`/pass/${e.id}`}
            className="relative mt-3.5 h-11 rounded-2xl bg-white text-[#0b0b10] font-semibold text-[14.5px] flex items-center justify-center gap-2 active:scale-[0.98] transition-transform">
            <QrCode className="w-[18px] h-[18px]" /> {tonight ? "Show my pass" : "My pass"}
          </Link>
        </div>
      </div>
      {moreCount > 0 && (
        <button type="button" onClick={onSeeAll} className="mt-2.5 w-full text-center text-[12.5px] text-muted-foreground">
          +{moreCount} more night{moreCount === 1 ? "" : "s"} booked · <span className="font-semibold text-[hsl(270_90%_75%)]">See all</span>
        </button>
      )}
    </div>
  );
}

// Activity: the night with the most friends going, as a big poster.
export function FeaturedNight({ item }) {
  const e = item.event;
  const friends = item.friends || [];
  const mayKnow = item.mayKnow || [];
  const lead = friends.length ? friends : mayKnow;
  const line = friends.length
    ? goingSentence(friends)
    : `${mayKnow.length} ${mayKnow.length === 1 ? "person" : "people"} you may know ${mayKnow.length === 1 ? "is" : "are"} going`;
  const cta = item.holdsTicket ? "You're going" : e.is_paid ? "Get tickets" : "See the night";
  const CtaIcon = item.holdsTicket ? Check : Ticket;
  return (
    <Link to={`/event/${e.id}`} className="block relative h-[340px] lg:h-[440px] rounded-[24px] overflow-hidden border border-border active:scale-[0.99] transition-transform lg:hover:border-[hsl(270_90%_65%/0.45)]">
      <Poster event={e} className="!absolute inset-0" />
      <div className="absolute inset-0 bg-[linear-gradient(180deg,rgb(0_0_0/0.05)_0%,rgb(0_0_0/0.4)_22%,rgb(5_5_10/0.9)_44%,rgb(5_5_10/0.98)_62%)]" />
      <div className="absolute inset-x-0 bottom-0 p-4">
        <div className="flex items-center gap-2.5">
          <Faces people={lead} size="lg" />
          <p className="text-[13px] font-semibold leading-snug min-w-0">
            {line}
            {friends.length > 0 && mayKnow.length > 0 && (
              <span className="block text-[12.5px] text-[hsl(270_90%_82%)]">+ {mayKnowLine(mayKnow.length)}</span>
            )}
          </p>
        </div>
        <h3 className="font-heading font-bold text-[24px] leading-[1.1] mt-3 line-clamp-2 break-words lg:text-[34px]">{e.title}</h3>
        <p className="text-[13px] text-[hsl(240_10%_78%)] mt-1 truncate">
          {[dayLabel(e.date), time12(e.start_time), e.venue_name].filter(Boolean).join(" · ")}
        </p>
        <div className="flex gap-2 mt-3.5">
          <span className="h-10 px-4 rounded-xl bg-white text-[#0b0b10] text-[13.5px] font-semibold inline-flex items-center gap-1.5">
            <CtaIcon className="w-4 h-4" /> {cta}
          </span>
          <span className="h-10 px-4 rounded-xl bg-white/10 border border-white/15 backdrop-blur text-[13.5px] font-semibold inline-flex items-center">
            See who's going
          </span>
        </div>
      </div>
    </Link>
  );
}

// Discover, for someone with no friends yet: a few people to add.
export function FriendsNudge({ sentSet, onAdd, onOpen, busy, onShare }) {
  return (
    <div className="mt-4 rounded-[24px] border border-[hsl(270_90%_65%/0.35)] p-[18px] bg-[radial-gradient(circle_at_100%_0%,hsl(320_90%_62%/0.2),transparent_60%),radial-gradient(circle_at_0%_100%,hsl(270_90%_65%/0.18),transparent_60%),hsl(240_15%_5%/0.9)]">
      <p className="font-heading font-bold text-[20px] leading-[1.15]">Going out is better<br />with friends</p>
      <p className="text-[13px] text-muted-foreground mt-2 leading-relaxed">Add the people you go out with and you'll see which nights they're going to.</p>
      <div className="mt-3">
        <PeopleYouMayKnow limit={3} sentSet={sentSet} onAdd={onAdd} onOpen={onOpen} busy={busy} />
      </div>
      <div className="flex gap-2 mt-3.5">
        <GradButton to="/friends" className="flex-1 px-3 text-[13.5px] whitespace-nowrap"><Users className="w-4 h-4 shrink-0" /> See more people</GradButton>
        <DarkButton onClick={onShare} className="flex-1 px-3 text-[13.5px] whitespace-nowrap"><Share className="w-4 h-4 shrink-0" /> Share my link</DarkButton>
      </div>
    </div>
  );
}

// Under a short Discover list: a nudge to host.
export function HostingCard() {
  return (
    <Link to="/create-event" className="mt-4 flex items-center gap-3 p-3.5 rounded-[20px] bg-[hsl(240_15%_5%/0.85)] border border-border active:scale-[0.99] transition-transform">
      <span className="w-[38px] h-[38px] rounded-xl grid place-items-center bg-[hsl(270_90%_65%/0.16)] text-[hsl(270_90%_78%)] shrink-0">
        <Sparkles className="w-[18px] h-[18px]" />
      </span>
      <span className="flex-1 min-w-0">
        <span className="block text-[14.5px] font-semibold">Hosting a night?</span>
        <span className="block text-[12px] text-muted-foreground mt-0.5">List it on DoorMan in a few minutes</span>
      </span>
      <ChevronRight className="w-[18px] h-[18px] text-[hsl(240_8%_40%)] shrink-0" />
    </Link>
  );
}

// One line of recent activity: a friend hosting a night, or a new friendship.
export function RecentRow({ item, onOpenProfile }) {
  const actor = item.actors?.[0] || {};
  const ev = item.event;
  const when = item.ts ? timeAgo(item.ts) : "";
  const first = String(actor.name || "").split(" ")[0];
  const text = item.type === "friend_hosting"
    ? <><b className="font-semibold">{first}</b> is hosting <b className="font-semibold">{ev?.title}</b></>
    : <>You and <b className="font-semibold">{actor.name}</b> are now friends</>;
  const Badge = item.type === "friend_hosting" ? Sparkles : UserPlus;
  const badgeBg = item.type === "friend_hosting" ? "bg-[hsl(40_95%_55%)]" : "bg-[hsl(160_70%_42%)]";
  const body = (
    <>
      <span className="relative shrink-0">
        <Avatar src={actor.picture} name={actor.name || "?"} email={actor.email} size="w-[42px] h-[42px]" textClass="text-[14px] font-bold text-white"
          className="bg-[linear-gradient(140deg,hsl(270_70%_45%),hsl(320_70%_45%))]" />
        <span className={`absolute -bottom-0.5 -right-0.5 w-[18px] h-[18px] rounded-full grid place-items-center border-2 border-background text-white ${badgeBg}`}>
          <Badge className="w-2.5 h-2.5" />
        </span>
      </span>
      <span className="flex-1 min-w-0">
        <span className="block text-[13.5px] leading-snug">{text}</span>
        <span className="block text-[11.5px] text-muted-foreground mt-0.5">{when}</span>
      </span>
      {ev ? <Poster event={ev} className="w-[42px] h-[42px] rounded-xl shrink-0" />
        : <span className="h-8 px-3 rounded-full bg-secondary border border-border text-[12px] font-semibold inline-flex items-center shrink-0">Profile</span>}
    </>
  );
  const cls = "w-full flex items-center gap-3 py-3 text-left [&+&]:border-t [&+&]:border-[hsl(240_10%_12%)]";
  return ev
    ? <Link to={`/event/${ev.id}`} className={cls}>{body}</Link>
    : <button type="button" onClick={() => onOpenProfile?.({ email: actor.email, name: actor.name, picture: actor.picture })} className={cls}>{body}</button>;
}

