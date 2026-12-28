import { Link, useLocation } from "react-router-dom";
import { Compass, Heart, Home, Mic2, Plus, UserCircle } from "lucide-react";
import { useNotifications } from "@/hooks/useNotifications";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import Avatar from "./Avatar";

// The side menu on a computer (lg and wider). Phones, tablets and the iOS app
// keep the bottom tab bar (BottomNav), which is hidden at lg. Same tabs and the
// same notification counts as BottomNav, plus Home, Host and Create event,
// which a phone reaches from the Home screen.
//
// Its width is --side-nav (set on .side-nav-shell in index.css): Layout pads
// the page by it, and bars fixed to the bottom of a page start after it.

const TABS = [
  { to: "/", match: (p) => p === "/", icon: Home, label: "Home" },
  // An event page is Discover; its management pages (/event/:id/guestlist,
  // /edit, /analytics, ...) are Host.
  { to: "/guest?tab=discover", match: (p) => p === "/guest" || /^\/event\/[^/]+\/?$/.test(p), icon: Compass, label: "Discover", notif: ["eventInvites", "transfers"] },
  { to: "/friends", match: (p) => p === "/friends", icon: Heart, label: "Activity", notif: ["friendRequests", "doorListInvite"] },
  { to: "/profile", match: (p) => p === "/profile", icon: UserCircle, label: "Profile", notif: ["coHost", "businessInvite"] },
  { to: "/host", match: (p) => p === "/host" || p.startsWith("/door-lists") || /^\/event\/[^/]+\/.+/.test(p) || p.startsWith("/promoter/"), icon: Mic2, label: "Host" },
];

export default function DesktopNav() {
  const { pathname } = useLocation();
  const { data: me } = useCurrentUser();
  const { data: notifs } = useNotifications();
  const counts = notifs?.counts ?? {};

  return (
    <nav aria-label="Main" className="hidden lg:flex fixed inset-y-0 left-0 z-50 w-[var(--side-nav)] flex-col bg-black/70 backdrop-blur-2xl border-r border-white/5">
      {/* Glow line down the edge, the side twin of the tab bar's top line */}
      <div aria-hidden className="absolute inset-y-0 right-0 w-px"
        style={{ background: "linear-gradient(180deg, transparent, hsl(270 90% 65% / 0.5), hsl(180 100% 50% / 0.35), transparent)" }} />

      <Link to="/" className="flex items-center gap-2.5 px-6 pt-7 pb-8">
        <img src="/logo-256.png" alt="" className="w-9 h-9 object-contain drop-shadow-[0_0_12px_hsl(270_90%_65%/0.55)]" />
        <span className="font-heading font-bold text-[24px] tracking-[-0.02em]">DoorMan</span>
      </Link>

      <div className="flex flex-col gap-1 px-3">
        {TABS.map(({ to, match, icon: Icon, label, notif }) => {
          const active = match(pathname);
          const count = notif ? notif.reduce((s, k) => s + (counts[k] || 0), 0) : 0;
          return (
            <Link key={to} to={to} aria-current={active ? "page" : undefined}
              className={`group relative flex items-center gap-3.5 h-12 px-4 rounded-2xl text-[15px] font-semibold transition-colors ${
                active ? "bg-white/[0.07] text-foreground" : "text-muted-foreground hover:text-foreground hover:bg-white/[0.04]"}`}>
              {active && (
                <span aria-hidden className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] h-6 rounded-full"
                  style={{ background: "linear-gradient(180deg, hsl(270 90% 70%), hsl(320 90% 62%))", boxShadow: "0 0 10px hsl(270 90% 65%)" }} />
              )}
              <Icon className={`w-[21px] h-[21px] shrink-0 transition-all ${active ? "text-primary drop-shadow-[0_0_6px_hsl(270_90%_65%/0.9)]" : ""}`} />
              <span className="flex-1">{label}</span>
              {count > 0 && (
                <span className="min-w-[22px] h-[22px] px-1.5 rounded-full grid place-items-center text-[11px] font-bold text-white bg-[linear-gradient(120deg,hsl(270_90%_65%),hsl(320_90%_62%))] shadow-[0_0_10px_hsl(300_90%_60%/0.6)]">
                  {count > 99 ? "99+" : count}
                </span>
              )}
            </Link>
          );
        })}
      </div>

      <div className="px-4 mt-6">
        <Link to="/create-event"
          className="flex items-center justify-center gap-2 h-12 rounded-2xl text-[15px] font-semibold text-white bg-[linear-gradient(135deg,hsl(270_90%_65%),hsl(295_85%_60%))] shadow-[0_0_0_1px_hsl(270_90%_75%/0.3),0_10px_30px_-8px_hsl(270_90%_60%/0.7)] hover:brightness-110 transition">
          <Plus className="w-[18px] h-[18px]" strokeWidth={2.5} /> Create event
        </Link>
      </div>

      {me && (
        <Link to="/profile" className="mt-auto mx-3 mb-5 flex items-center gap-3 p-2.5 rounded-2xl hover:bg-white/[0.04] transition-colors">
          <Avatar src={me.profile_picture} name={me.full_name || me.email} email={me.email} look={me.avatar_look || ""}
            size="w-10 h-10" textClass="text-[14px]" />
          <span className="min-w-0">
            <span className="block text-[14px] font-semibold truncate">{me.full_name || "Your profile"}</span>
            <span className="block text-[12px] text-muted-foreground truncate">{me.instagram ? `@${me.instagram}` : "View profile"}</span>
          </span>
        </Link>
      )}
    </nav>
  );
}
