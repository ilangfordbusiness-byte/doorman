import { useState, useEffect, useRef } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeftRight, Ban, Building2, Camera, ChevronRight, Disc3, Ghost, Image as ImageIcon, Instagram,
  ListChecks, LogOut, MapPin, Megaphone, Mic2, Pencil, Plus, Share, Shield, Ticket, UserPlus, UserRound, Users, Palette,
} from "lucide-react";
import { api } from "@/api/data";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/use-toast";
import LoadingSpinner from "../components/LoadingSpinner";
import Avatar from "../components/Avatar";
import ProfilePictureEditor from "../components/ProfilePictureEditor";
import CreateBusinessDialog from "../components/business/CreateBusinessDialog";
import CoHostInvitesSection from "../components/CoHostInvitesSection";
import BusinessMemberInvitesSection from "../components/BusinessMemberInvitesSection";
import DoorListInvitesSection from "../components/DoorListInvitesSection";
import PushStatusLine from "../components/PushStatusLine";
import PayoutsCard from "../components/PayoutsCard";
import PromoterList, { usePromoterAccount } from "../components/PromoterList";
import BlockedUsersList, { useBlockedUsers } from "../components/BlockedUsersList";
import ProfileSheet from "../components/profile/ProfileSheet";
import EditProfileSheet from "../components/profile/EditProfileSheet";
import AvatarLookSheet from "../components/profile/AvatarLookSheet";
import DjProfileSheet from "../components/profile/DjProfileSheet";
import NightCard from "../components/profile/NightCard";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { useFriendsData } from "@/hooks/useFriendsData";
import { useHomeDashboard } from "@/hooks/useHomeDashboard";
import { useNotifications } from "@/hooks/useNotifications";
import { useSwitchAccount } from "@/hooks/useActiveAccount";
import { canUseDoorLists } from "@/lib/featureAccess";
import { getAppMarketingVersion, shareUrl } from "@/lib/native";
import { appBaseUrl, withPreviewVersion } from "@/lib/appUrl";

// Counted the same way as get_public_profile, so the profile and its share
// link show the same numbers. A night out is a check-in at the door.
const isCheckedIn = (e) => ["checked_in", "checked_out"].includes(e.status) || !!e.checked_in_at;
const holdsTicket = (e) => ["invited", "approved"].includes(e.status) || isCheckedIn(e);
const isDeletedAccount = (email) => /@deleted\.doorman$/i.test(String(email || ""));
const STRIP_MAX = 12;

// The user's nights: personal events they host (published or completed) and
// events they hold a ticket for. Upcoming first (soonest first), then the past
// ones they were checked in at or hosted (latest first). Drafts, cancelled
// events and past tickets that were never scanned are left out.
async function loadNights(me) {
  const [hostedRows, entries] = await Promise.all([
    api.entities.Event.filter({ host_email: me.email }),
    api.entities.GuestlistEntry.filter({ guest_email: me.email }),
  ]);
  const hosted = hostedRows.filter((e) => !e.business_id && ["published", "completed"].includes(e.status));
  const hostedIds = new Set(hosted.map((e) => e.id));
  const held = entries.filter(holdsTicket);
  const attendedIds = new Set(held.filter(isCheckedIn).map((e) => e.event_id));

  const ids = [...new Set(held.map((e) => e.event_id))].filter((id) => id && !hostedIds.has(id));
  const guestEvents = [];
  for (let i = 0; i < ids.length; i += 100) {
    guestEvents.push(...await api.entities.Event.filter({ id: { $in: ids.slice(i, i + 100) } }));
  }

  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const nights = [];
  for (const event of [...hosted, ...guestEvents]) {
    if (!event?.date || ["draft", "cancelled"].includes(event.status)) continue;
    const upcoming = event.date >= today;
    const isHost = hostedIds.has(event.id);
    if (!upcoming && !isHost && !attendedIds.has(event.id)) continue;
    nights.push({ event, upcoming, hosted: isHost });
  }
  const up = nights.filter((n) => n.upcoming).sort((a, b) => a.event.date.localeCompare(b.event.date));
  const past = nights.filter((n) => !n.upcoming).sort((a, b) => b.event.date.localeCompare(a.event.date));
  return {
    nights: [...up, ...past],
    nightsOut: entries.filter(isCheckedIn).length,
    hosted: hosted.length,
  };
}

// "Sam is going", "Sam and Ella are going", "Sam, Ella and 4 others are going".
function goingLine(friends, title) {
  const names = friends.map((f) => String(f.name || "").split(" ")[0]).filter(Boolean);
  if (!names.length) return null;
  const rest = names.length - 2;
  const who = names.length === 1 ? `${names[0]} is`
    : names.length === 2 ? `${names[0]} and ${names[1]} are`
    : `${names[0]}, ${names[1]} and ${rest} other${rest === 1 ? "" : "s"} are`;
  return `${who} going to ${title}`;
}

const TILE_TONES = {
  door: "bg-[hsl(160_70%_45%/0.14)] text-[hsl(160_70%_50%)]",
  biz: "bg-[hsl(200_80%_55%/0.14)] text-[hsl(200_90%_70%)]",
  dj: "bg-[hsl(40_90%_55%/0.14)] text-[hsl(40_95%_65%)]",
  promo: "bg-[hsl(320_90%_62%/0.14)] text-[hsl(320_90%_72%)]",
};

// A small tool tile. `wide` is the odd tile out, which takes the full row.
function Tile({ icon: Icon, tone, title, sub, badge = null, wide = false, onClick = undefined, to = undefined }) {
  const body = (
    <>
      <span className={`w-[38px] h-[38px] rounded-xl grid place-items-center shrink-0 ${TILE_TONES[tone]}`}>
        <Icon className="w-[18px] h-[18px]" />
      </span>
      <span className={`block min-w-0 ${wide ? "flex-1" : "mt-3"}`}>
        <span className={`block text-[14.5px] font-semibold leading-tight ${wide ? "truncate" : "line-clamp-2 break-words"}`}>{title}</span>
        <span className="block text-[11.5px] text-muted-foreground mt-0.5 leading-[1.35]">{sub}</span>
      </span>
      {badge && (
        <span className="absolute top-3 right-3 text-[10px] font-bold px-2 py-[3px] rounded-full bg-[hsl(160_70%_45%/0.15)] text-[hsl(160_70%_50%)]">{badge}</span>
      )}
    </>
  );
  const cls = `relative overflow-hidden rounded-[20px] p-3.5 text-left border border-border bg-card/80 active:scale-[0.98] transition-transform ${
    wide ? "col-span-2 flex items-center gap-3" : "min-h-[108px] flex flex-col"}`;
  return to
    ? <Link to={to} className={cls}>{body}</Link>
    : <button type="button" onClick={onClick} className={cls}>{body}</button>;
}

function SettingsRow({ icon: Icon, title, sub = null, value = null, danger = false, onClick = undefined, to = undefined }) {
  const body = (
    <>
      <span className={`w-8 h-8 rounded-[10px] grid place-items-center shrink-0 ${danger ? "bg-destructive/10 text-[hsl(0_80%_68%)]" : "bg-secondary text-[hsl(240_10%_75%)]"}`}>
        <Icon className="w-4 h-4" />
      </span>
      <span className="flex-1 min-w-0">
        <span className="block text-[14.5px] font-medium">{title}</span>
        {sub && <span className="block text-xs text-muted-foreground mt-px truncate">{sub}</span>}
      </span>
      {value != null && <span className="text-[12.5px] text-muted-foreground">{value}</span>}
      {!danger && <ChevronRight className="w-[18px] h-[18px] text-[hsl(240_8%_40%)] shrink-0" />}
    </>
  );
  const cls = `w-full flex items-center gap-3 p-3.5 text-left [&+&]:border-t [&+&]:border-[hsl(240_10%_12%)] active:bg-secondary/40 transition-colors ${danger ? "text-[hsl(0_80%_68%)]" : ""}`;
  return to
    ? <Link to={to} className={cls}>{body}</Link>
    : <button type="button" onClick={onClick} className={cls}>{body}</button>;
}

function SectionHead({ title, action = null }) {
  return (
    <div className="flex items-baseline justify-between mb-3">
      <h2 className="font-heading font-bold text-[19px] tracking-tight">{title}</h2>
      {action}
    </div>
  );
}

function EmptyCard({ icon: Icon, title, text, action, onAction = undefined, to = undefined }) {
  const btn = "inline-flex items-center gap-1.5 mt-3 h-[38px] px-4 rounded-xl font-semibold text-[13.5px] text-white bg-[linear-gradient(120deg,hsl(270_90%_65%),hsl(300_85%_62%)_60%,hsl(320_90%_62%))]";
  return (
    <div className="rounded-[20px] border border-dashed border-border p-5 text-center bg-card/60">
      <div className="w-[46px] h-[46px] rounded-[14px] mx-auto mb-2.5 grid place-items-center bg-primary/[0.12] text-[hsl(270_90%_75%)]">
        <Icon className="w-5 h-5" />
      </div>
      <p className="text-sm font-semibold">{title}</p>
      <p className="mt-1 text-[12.5px] text-muted-foreground leading-[1.45]">{text}</p>
      {to ? <Link to={to} className={btn}>{action}</Link> : <button type="button" onClick={onAction} className={btn}>{action}</button>}
    </div>
  );
}

export default function Profile() {
  const { toast } = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { switchToBusiness } = useSwitchAccount();
  const { data: me, isLoading: userLoading, refetch: refetchUser } = useCurrentUser();
  const user = /** @type {any} */ (me);
  const { data: notifs } = useNotifications();
  const { data: friendsData } = useFriendsData();
  const { data: home } = useHomeDashboard();
  const { data: blocked = [] } = useBlockedUsers();
  const promoter = usePromoterAccount(user?.email);

  const nightsQuery = useQuery({
    queryKey: ["profileNights", user?.id],
    queryFn: () => loadNights(user),
    enabled: !!user?.email,
    staleTime: 60 * 1000,
  });
  const { data: businessAccounts = [] } = useQuery({
    queryKey: ["myBusinesses", user?.email],
    queryFn: () => api.businesses.mine(user.email),
    enabled: !!user?.email,
    staleTime: 60 * 1000,
  });
  // Door lists: allow-listed owners and anyone invited to a list (RLS returns
  // only lists the user owns or was invited to).
  const { data: hasDoorLists = false } = useQuery({
    queryKey: ["hasDoorLists", user?.id],
    queryFn: async () => (await api.entities.DoorList.list(undefined, 1)).length > 0,
    enabled: !!user?.id,
    staleTime: 5 * 60 * 1000,
  });

  const [sheet, setSheet] = useState(null); // "edit" | "colours" | "dj" | "promoter" | "business" | "blocked" | "nights"
  const [showPhotoMenu, setShowPhotoMenu] = useState(false);
  const [pendingPhoto, setPendingPhoto] = useState(null);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [showCreateBiz, setShowCreateBiz] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [appVersion, setAppVersion] = useState(null);
  const fileInputRef = useRef(null);
  const cameraInputRef = useRef(null);
  const photoMenuRef = useRef(null);

  useEffect(() => { getAppMarketingVersion().then(setAppVersion); }, []);

  // Close the photo menu on a tap anywhere else.
  useEffect(() => {
    if (!showPhotoMenu) return;
    const close = (e) => { if (!photoMenuRef.current?.contains(e.target)) setShowPhotoMenu(false); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [showPhotoMenu]);

  function savedUser(updated) {
    if (updated) queryClient.setQueryData(["currentUser"], updated);
  }

  function handlePhotoChange(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    setPendingPhoto(file);
    setShowPhotoMenu(false);
    e.target.value = "";
  }

  async function handlePhotoSave(file_url) {
    setUploadingPhoto(true);
    try {
      savedUser(await api.auth.updateMe({ profile_picture: file_url }));
      setPendingPhoto(null);
      toast({ title: "Photo updated" });
    } catch (e) {
      toast({ title: e?.message || "Couldn't update your photo", variant: "destructive" });
    }
    setUploadingPhoto(false);
  }

  async function handleShare() {
    const url = withPreviewVersion(`${appBaseUrl()}/u/${user.id}`, user.full_name, user.profile_picture, user.location);
    const result = await shareUrl({ title: `${user.full_name} on DoorMan`, url });
    if (result === "copied") toast({ title: "Profile link copied" });
  }

  async function handleSwitchBusiness(id) {
    try {
      await switchToBusiness(id);
      navigate("/business/create-event");
    } catch (e) {
      toast({ title: e?.message || "Couldn't switch account", variant: "destructive" });
    }
  }

  async function handleDeleteAccount() {
    if (deleteConfirmText !== "DELETE") return;
    setDeleting(true);
    try {
      // Anonymises the account and signs out (redirects to the login screen).
      await api.auth.deleteAccount();
    } catch (e) {
      toast({ title: e.message || "Couldn't delete account", variant: "destructive" });
      setDeleting(false);
    }
  }

  if (userLoading) return <LoadingSpinner fullScreen />;
  if (!user) return (
    <div className="max-w-lg mx-auto px-4 pt-10 text-center">
      <p className="text-sm text-muted-foreground">Couldn't load your profile.</p>
      <Button className="mt-4" onClick={() => refetchUser()}>Try again</Button>
    </div>
  );

  const instagram = String(user.instagram || "").replace(/^@+/, "");
  const snapchat = String(user.snapchat || "").replace(/^@+/, "");
  // "Dec 2026" (en-US short months match moment's: "Sep", not "Sept").
  const joinedAt = user.created_date ? new Date(user.created_date) : null;
  const joined = joinedAt && !Number.isNaN(joinedAt.getTime())
    ? joinedAt.toLocaleDateString("en-US", { month: "short", year: "numeric" }) : null;
  const friends = (friendsData?.friends ?? []).filter((f) => !isDeletedAccount(f.email));
  const going = home?.event && home?.friendsGoing?.length ? goingLine(home.friendsGoing, home.event.title) : null;
  const nights = nightsQuery.data?.nights ?? [];
  const hasDjInfo = ["bio", "booking_email", "music_link", "genres"].some((k) => user[k]);
  const promoterCount = promoter.promoters.length;
  const firstBiz = businessAccounts[0];

  const stats = [
    { label: "Nights out", value: nightsQuery.data?.nightsOut, grad: "bg-[linear-gradient(120deg,hsl(270_90%_65%),hsl(300_85%_62%)_60%,hsl(320_90%_62%))]" },
    { label: "Friends", value: friendsData ? friends.length : undefined, grad: "bg-[linear-gradient(120deg,hsl(190_90%_60%),hsl(250_90%_72%))]" },
    { label: "Hosted", value: nightsQuery.data?.hosted, grad: "bg-[linear-gradient(120deg,hsl(40_95%_62%),hsl(320_90%_66%))]" },
  ];

  const tiles = [];
  if (canUseDoorLists(user) || hasDoorLists) {
    tiles.push({ id: "door", icon: ListChecks, tone: "door", title: "Door lists", sub: "Import a Partiful list and check people in", to: "/door-lists" });
  }
  tiles.push(firstBiz
    ? {
      id: "biz", icon: Building2, tone: "biz",
      title: businessAccounts.length > 1 ? "Business accounts" : firstBiz.business_name,
      sub: businessAccounts.length > 1
        ? `${businessAccounts.length} accounts · tap to switch`
        : `${firstBiz.owner_id === user.id ? "Owner" : "Team member"} · tap to switch`,
      onClick: () => setSheet("business"),
    }
    : { id: "biz", icon: Building2, tone: "biz", title: "Business account", sub: "Run events as your brand, with its own payouts", onClick: () => setShowCreateBiz(true) });
  tiles.push({
    id: "dj", icon: Disc3, tone: "dj", title: "DJ profile",
    sub: hasDjInfo ? "Your bio, mixes and booking email" : "Get booked: add your bio and mixes",
    badge: hasDjInfo ? "Live" : null, onClick: () => setSheet("dj"),
  });
  tiles.push({
    id: "promo", icon: Megaphone, tone: "promo", title: "Promoter",
    sub: promoterCount ? "Your links and commission" : "Hosts add you here to earn per ticket",
    badge: promoterCount ? `${promoterCount} event${promoterCount === 1 ? "" : "s"}` : null,
    onClick: () => setSheet("promoter"),
  });

  const chip = "inline-flex items-center gap-1.5 h-8 px-3 rounded-full bg-secondary border border-border text-[13px] font-medium max-w-full";

  return (
    <div className="relative max-w-lg mx-auto pb-8 lg:max-w-[1180px] lg:px-10 lg:pt-6 lg:pb-16">
      {/* Background glows, clipped to the page width */}
      <div className="pointer-events-none absolute inset-x-0 top-0 h-[520px] overflow-hidden" aria-hidden="true">
        <div className="absolute w-[420px] h-[420px] -top-[150px] -left-[170px] rounded-full bg-[radial-gradient(circle,hsl(270_90%_65%/0.45),transparent_65%)] animate-blob motion-reduce:animate-none" />
        <div className="absolute w-[380px] h-[380px] top-[60px] -right-[200px] rounded-full bg-[radial-gradient(circle,hsl(320_90%_62%/0.28),transparent_65%)] animate-blob-reverse motion-reduce:animate-none" />
      </div>

      <div className="relative px-[18px] lg:px-0">
        <div className="flex items-center justify-between pt-4 pb-3 px-0.5">
          <h1 className="font-heading font-bold text-[26px] tracking-tight lg:text-[44px] lg:tracking-[-0.03em]">Profile</h1>
          <button type="button" onClick={handleShare} aria-label="Share my profile"
            className="w-[38px] h-[38px] rounded-xl grid place-items-center bg-secondary/80 border border-border active:scale-95 transition-transform">
            <Share className="w-[18px] h-[18px]" />
          </button>
        </div>

        {/* Computer: who you are on the left, held in view; everything else
            on the right. Phone: one column, in this order. */}
        <div className="lg:grid lg:grid-cols-[360px_minmax(0,1fr)] lg:gap-12 lg:items-start lg:mt-4">
        <div className="lg:sticky lg:top-6 lg:rounded-[28px] lg:border lg:border-border lg:bg-card/50 lg:backdrop-blur lg:p-7 lg:pb-6">
        {/* Identity */}
        <div className="flex flex-col items-center text-center pt-1.5">
          <div className="relative w-[108px] h-[108px]" ref={photoMenuRef}>
            <div className="absolute inset-0 rounded-full bg-[conic-gradient(from_0deg,hsl(270_90%_65%),hsl(320_90%_62%),hsl(190_90%_60%),hsl(270_90%_65%))] animate-[spin_6s_linear_infinite] motion-reduce:animate-none" />
            <Avatar src={user.profile_picture} name={user.full_name} look={user.avatar_look || ""} size="w-[100px] h-[100px]" textClass="text-[38px] font-heading font-bold text-white"
              className="absolute inset-1 border-[3px] border-background bg-[linear-gradient(140deg,hsl(270_70%_45%),hsl(320_70%_45%))]" enlargeable />
            <button type="button" aria-label="Change profile photo" aria-expanded={showPhotoMenu}
              onClick={() => setShowPhotoMenu((s) => !s)} disabled={uploadingPhoto}
              className="absolute right-0 bottom-0.5 w-8 h-8 rounded-full bg-white text-[#111] grid place-items-center border-[3px] border-background">
              {uploadingPhoto
                ? <span className="w-3 h-3 border-2 border-black/30 border-t-black rounded-full animate-spin" />
                : <Camera className="w-[15px] h-[15px]" />}
            </button>
            {showPhotoMenu && (
              <div className="absolute top-full left-1/2 -translate-x-1/2 mt-2 z-20 bg-card border border-border rounded-xl shadow-xl py-1 w-44 text-left">
                <button type="button" className="w-full px-3 py-2.5 text-sm hover:bg-secondary flex items-center gap-2" onClick={() => cameraInputRef.current?.click()}>
                  <Camera className="w-4 h-4 text-primary" /> Take photo
                </button>
                <button type="button" className="w-full px-3 py-2.5 text-sm hover:bg-secondary flex items-center gap-2" onClick={() => fileInputRef.current?.click()}>
                  <ImageIcon className="w-4 h-4 text-muted-foreground" /> Choose photo
                </button>
                <button type="button" className="w-full px-3 py-2.5 text-sm hover:bg-secondary flex items-center gap-2" onClick={() => { setShowPhotoMenu(false); setSheet("colours"); }}>
                  <Palette className="w-4 h-4 text-muted-foreground" /> Profile colours
                </button>
              </div>
            )}
            <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={handlePhotoChange} />
            <input ref={cameraInputRef} type="file" accept="image/*" capture="user" className="hidden" onChange={handlePhotoChange} />
          </div>

          <h2 className="mt-3.5 font-heading font-bold text-[28px] leading-[1.1] tracking-tight break-words max-w-full">
            {user.full_name || "Add your name"}
          </h2>
          {(user.location || joined) && (
            <p className="mt-1.5 text-sm text-muted-foreground flex items-center justify-center gap-1.5 flex-wrap">
              {user.location && <><MapPin className="w-3.5 h-3.5" /><span>{user.location}</span></>}
              {user.location && joined && <span aria-hidden="true">·</span>}
              {joined && <span>on DoorMan since {joined}</span>}
            </p>
          )}

          <div className="flex gap-2 mt-3.5 flex-wrap justify-center max-w-full">
            {instagram ? (
              <a href={`https://instagram.com/${encodeURIComponent(instagram)}`} target="_blank" rel="noopener noreferrer" className={`${chip} text-[hsl(330_90%_72%)]`}>
                <Instagram className="w-[15px] h-[15px] shrink-0" /><span className="truncate">@{instagram}</span>
              </a>
            ) : (
              <button type="button" onClick={() => setSheet("edit")} className={`${chip} text-muted-foreground border-dashed`}>
                <Plus className="w-[15px] h-[15px]" /> Instagram
              </button>
            )}
            {snapchat ? (
              <a href={`https://www.snapchat.com/add/${encodeURIComponent(snapchat)}`} target="_blank" rel="noopener noreferrer" className={`${chip} text-[hsl(52_95%_60%)]`}>
                <Ghost className="w-[15px] h-[15px] shrink-0" /><span className="truncate">@{snapchat}</span>
              </a>
            ) : (
              <button type="button" onClick={() => setSheet("edit")} className={`${chip} text-muted-foreground border-dashed`}>
                <Plus className="w-[15px] h-[15px]" /> Snapchat
              </button>
            )}
          </div>

          <button type="button" onClick={() => setSheet("edit")}
            className="inline-flex items-center gap-1.5 mt-4 h-[38px] px-[18px] rounded-full bg-white text-[#0b0b10] font-semibold text-sm active:scale-95 transition-transform">
            <Pencil className="w-[15px] h-[15px]" /> Edit profile
          </button>
        </div>

        {/* Stats */}
        <div className="grid grid-cols-3 mt-[22px] rounded-[20px] bg-card/80 border border-border">
          {stats.map((s, i) => (
            <div key={s.label} className={`relative pt-3.5 pb-3 px-1.5 text-center ${i ? "before:absolute before:left-0 before:top-[18px] before:bottom-[18px] before:w-px before:bg-border" : ""}`}>
              <b className={`block font-heading font-bold text-[26px] leading-none bg-clip-text text-transparent ${s.grad} ${s.value == null ? "opacity-40" : ""}`}>
                {s.value == null ? "–" : s.value}
              </b>
              <span className="block mt-1.5 text-[11px] font-semibold tracking-[0.06em] uppercase text-muted-foreground">{s.label}</span>
            </div>
          ))}
        </div>

        </div>

        {/* The -26px cancels the top margin of whichever section comes
            first (the invites when there are any, else Your nights). */}
        <div className="min-w-0 lg:-mt-[26px]">
        {/* Invites waiting for an answer */}
        <div className="mt-5 empty:hidden lg:mt-[26px]">
          <CoHostInvitesSection invites={notifs?.coHostInvites ?? []} />
          <BusinessMemberInvitesSection invites={notifs?.businessInvites ?? []} />
          <DoorListInvitesSection invites={notifs?.doorListInvites} />
        </div>

        {/* Your nights */}
        <section className="mt-[26px]">
          <SectionHead title="Your nights" action={nights.length > 3 && (
            <button type="button" onClick={() => setSheet("nights")} className="text-[13px] font-semibold text-[hsl(270_90%_75%)]">See all</button>
          )} />
          {nightsQuery.isLoading ? (
            <div className="flex gap-2.5 overflow-hidden" aria-label="Loading your nights">
              {[0, 1, 2].map((i) => (
                <div key={i} className="w-[118px] shrink-0">
                  <div className="h-[150px] rounded-2xl bg-secondary animate-pulse motion-reduce:animate-none" />
                  <div className="h-3 w-20 mt-2 rounded bg-secondary animate-pulse motion-reduce:animate-none" />
                </div>
              ))}
            </div>
          ) : nightsQuery.isError ? (
            <div className="rounded-[20px] border border-border bg-card/60 p-4 text-center">
              <p className="text-sm text-muted-foreground">Couldn't load your nights.</p>
              <button type="button" onClick={() => nightsQuery.refetch()} className="mt-2 text-sm font-semibold text-[hsl(270_90%_75%)]">Try again</button>
            </div>
          ) : nights.length ? (
            <div className="flex gap-2.5 overflow-x-auto -mx-[18px] px-[18px] scroll-px-[18px] pb-1 snap-x snap-mandatory [scrollbar-width:none] [&::-webkit-scrollbar]:hidden lg:grid lg:grid-cols-4 xl:grid-cols-5 lg:gap-4 lg:overflow-visible lg:mx-0 lg:px-0">
              {nights.slice(0, STRIP_MAX).map((n) => <NightCard key={n.event.id} night={n} />)}
            </div>
          ) : (
            <EmptyCard icon={Ticket} title="Your nights out live here"
              text="Every event you go to is saved to your profile, with the poster and the date."
              action="Find something on" to="/guest?tab=discover" />
          )}
        </section>

        {/* Friends */}
        <section className="mt-[26px]">
          <SectionHead title="Friends" />
          {friendsData && !friends.length ? (
            <EmptyCard icon={Users} title="Find your friends"
              text="See who's going out and send each other tickets."
              action={<><UserPlus className="w-4 h-4" /> Add friends</>} to="/friends" />
          ) : (
            <Link to="/friends" className="flex flex-wrap items-center gap-3 p-3.5 rounded-[20px] bg-card/80 border border-border active:scale-[0.99] transition-transform">
              <div className="flex">
                {(friends.length ? friends.slice(0, 4) : [null, null, null]).map((f, i) => (
                  f ? (
                    <Avatar key={f.email} src={f.picture} name={f.name} email={f.email} size="w-[34px] h-[34px]" textClass="text-[11px] font-bold text-white"
                      className={`border-2 border-card bg-[linear-gradient(140deg,hsl(270_70%_45%),hsl(320_70%_45%))] ${i ? "-ml-2.5" : ""}`} />
                  ) : (
                    <span key={i} className={`w-[34px] h-[34px] rounded-full border-2 border-card bg-secondary animate-pulse motion-reduce:animate-none ${i ? "-ml-2.5" : ""}`} />
                  )
                ))}
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-[14.5px] font-semibold">{friendsData ? `${friends.length} friend${friends.length === 1 ? "" : "s"}` : "Friends"}</p>
                <p className="text-xs text-muted-foreground mt-0.5 truncate">
                  {friends.length
                    ? friends.slice(0, 3).map((f) => String(f.name || "").split(" ")[0]).filter(Boolean).join(", ") + (friends.length > 3 ? " and more" : "")
                    : "Loading…"}
                </p>
              </div>
              <span className="h-[34px] px-[13px] rounded-full bg-secondary border border-border text-[13px] font-semibold inline-flex items-center gap-1 whitespace-nowrap">
                See all <ChevronRight className="w-3.5 h-3.5" />
              </span>
              {going && (
                <p className="basis-full flex items-center gap-2 pt-3 border-t border-[hsl(240_10%_12%)] text-[13px] text-[hsl(240_10%_78%)]">
                  <span className="w-[7px] h-[7px] rounded-full bg-[hsl(160_70%_50%)] shadow-[0_0_0_4px_hsl(160_70%_45%/0.15)] shrink-0" />
                  <span className="min-w-0">{going}</span>
                </p>
              )}
            </Link>
          )}
        </section>

        {/* Your tools */}
        <section className="mt-[26px]">
          <SectionHead title="Your tools" />
          <div className="grid grid-cols-2 gap-2.5">
            <Link to="/host" className="col-span-2 flex items-center gap-3 p-3.5 rounded-[20px] border border-primary/35 [background:linear-gradient(120deg,hsl(270_60%_20%/0.55),hsl(320_60%_18%/0.35)),hsl(240_15%_5%)] active:scale-[0.99] transition-transform">
              <span className="w-11 h-11 rounded-xl grid place-items-center text-white bg-[linear-gradient(120deg,hsl(270_90%_65%),hsl(300_85%_62%)_60%,hsl(320_90%_62%))] shrink-0">
                <Mic2 className="w-5 h-5" />
              </span>
              <span className="flex-1 min-w-0">
                <span className="block text-base font-semibold">Host mode</span>
                <span className="block text-[11.5px] text-muted-foreground mt-0.5">Create and run your events</span>
              </span>
              <ChevronRight className="w-[18px] h-[18px] text-muted-foreground" />
            </Link>

            <PayoutsCard className="col-span-2" />

            {tiles.map((t, i) => (
              <Tile key={t.id} {...t} wide={tiles.length % 2 === 1 && i === tiles.length - 1} />
            ))}
          </div>
        </section>

        {/* Settings */}
        <section className="mt-[26px]">
          <SectionHead title="Settings" />
          <div className="rounded-[20px] bg-card/80 border border-border overflow-hidden">
            <SettingsRow icon={UserRound} title="Personal details" sub="Name, phone, Instagram, location" onClick={() => setSheet("edit")} />
            <SettingsRow icon={Ban} title="Blocked users" value={blocked.length || null} onClick={() => setSheet("blocked")} />
            {user.role === "admin" && <SettingsRow icon={Shield} title="Admin panel" to="/admin" />}
            <SettingsRow icon={LogOut} title="Sign out" danger onClick={() => api.auth.logout()} />
          </div>
        </section>

        <footer className="mt-[22px] text-center text-xs text-muted-foreground">
          <div className="flex justify-center gap-4">
            <Link to="/terms" className="hover:text-foreground">Terms of Use</Link>
            <Link to="/privacy" className="hover:text-foreground">Privacy Policy</Link>
            <a href="mailto:contact@thedoorman.app" className="hover:text-foreground">Contact us</a>
          </div>
          <button type="button" onClick={() => setShowDeleteConfirm(true)} className="mt-3.5 text-[12.5px] font-medium text-[hsl(0_60%_60%/0.8)]">
            Delete account
          </button>
          {appVersion && <p className="mt-3.5 text-[10.5px] text-[hsl(240_8%_30%)]">DoorMan {appVersion}</p>}
          <PushStatusLine />
        </footer>
        </div>
        </div>
      </div>

      {/* Sheets */}
      <EditProfileSheet open={sheet === "edit"} onOpenChange={(o) => setSheet(o ? "edit" : null)} user={user} onSaved={savedUser} />
      <AvatarLookSheet open={sheet === "colours"} onOpenChange={(o) => setSheet(o ? "colours" : null)} user={user} onSaved={savedUser} />
      <DjProfileSheet open={sheet === "dj"} onOpenChange={(o) => setSheet(o ? "dj" : null)} user={user} onSaved={savedUser} />
      <ProfileSheet open={sheet === "promoter"} onOpenChange={(o) => setSheet(o ? "promoter" : null)} title="Promoter"
        description="Hosts add you to their events as a promoter. Share your link and earn on every ticket it sells.">
        {promoter.loading
          ? <div className="py-6 flex justify-center"><span className="w-5 h-5 border-2 border-primary/30 border-t-primary rounded-full animate-spin" /></div>
          : <PromoterList promoters={promoter.promoters} events={promoter.events} />}
      </ProfileSheet>
      <ProfileSheet open={sheet === "business"} onOpenChange={(o) => setSheet(o ? "business" : null)} title="Business accounts"
        description="Switch to run events as your business, or edit its details.">
        <div className="space-y-2">
          {businessAccounts.map((b) => (
            <div key={b.id} className="flex items-center gap-3 bg-secondary/40 rounded-xl p-3 border border-border/50">
              <button type="button" onClick={() => navigate(`/business/${b.id}/edit`)} className="flex items-center gap-3 flex-1 min-w-0 text-left">
                <Avatar kind="business" src={b.business_picture} name={b.business_name} size="w-9 h-9" textClass="text-sm" />
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-semibold truncate">{b.business_name}</span>
                  <span className="block text-[11px] text-muted-foreground truncate">{b.owner_id === user.id ? "Owner" : "Team member"} · Edit</span>
                </span>
              </button>
              <Button size="sm" className="rounded-lg gap-1.5 shrink-0" onClick={() => handleSwitchBusiness(b.id)}>
                <ArrowLeftRight className="w-3.5 h-3.5" /> Switch
              </Button>
            </div>
          ))}
        </div>
      </ProfileSheet>
      <ProfileSheet open={sheet === "blocked"} onOpenChange={(o) => setSheet(o ? "blocked" : null)} title="Blocked users">
        <BlockedUsersList />
      </ProfileSheet>
      <ProfileSheet open={sheet === "nights"} onOpenChange={(o) => setSheet(o ? "nights" : null)} title="Your nights">
        <div className="grid grid-cols-3 gap-x-2.5 gap-y-4">
          {nights.map((n) => <NightCard key={n.event.id} night={n} wide onNavigate={() => setSheet(null)} />)}
        </div>
      </ProfileSheet>

      {showDeleteConfirm && (
        <div className="fixed inset-0 bg-black/70 flex items-end justify-center z-[60] px-4" style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 16px)" }}>
          <div className="bg-card rounded-2xl border border-border p-6 w-full max-w-sm">
            <p className="font-heading font-bold text-lg mb-1">Delete account</p>
            <p className="text-sm text-muted-foreground mb-4">This closes your account for good: you'll be signed out and unable to sign back in, and your name, phone, Instagram and photo are removed. Type <strong>DELETE</strong> to confirm.</p>
            <Input
              placeholder="Type DELETE"
              value={deleteConfirmText}
              onChange={(e) => setDeleteConfirmText(e.target.value)}
              className="bg-secondary/50 border-border h-11 rounded-xl mb-3"
              autoFocus
            />
            <div className="flex gap-2">
              <Button variant="outline" className="flex-1 rounded-xl" onClick={() => { setShowDeleteConfirm(false); setDeleteConfirmText(""); }}>
                Cancel
              </Button>
              <Button
                className="flex-1 rounded-xl bg-destructive hover:bg-destructive/90"
                disabled={deleteConfirmText !== "DELETE" || deleting}
                onClick={handleDeleteAccount}
              >
                {deleting ? "Deleting..." : "Delete"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {pendingPhoto && (
        <ProfilePictureEditor file={pendingPhoto} onSave={handlePhotoSave} onClose={() => setPendingPhoto(null)} />
      )}

      {showCreateBiz && (
        <CreateBusinessDialog user={user} onClose={() => setShowCreateBiz(false)} />
      )}
    </div>
  );
}
