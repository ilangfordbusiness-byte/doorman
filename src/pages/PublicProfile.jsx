import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import moment from "moment";
import { ArrowLeft, Check, Clock, Ghost, Instagram, MapPin, Pencil, UserPlus } from "lucide-react";
import { api } from "@/api/data";
import { useAuth } from "@/lib/AuthContext";
import { useToast } from "@/components/ui/use-toast";
import Avatar from "@/components/Avatar";
import LoadingSpinner from "@/components/LoadingSpinner";
import { Button } from "@/components/ui/button";
import { SignedOutTopBar, SignupBar } from "@/components/SignedOutPreview";

// A shared profile (/u/:id), from the profile page's share button. It shows
// what get_public_profile returns: name, photo, socials, city and the three
// counts, never an email or phone. Signed out it is a preview with a sign-up
// bar; signed in it has an add-friend button. Nothing shows for an unknown,
// nameless, banned or deleted account, or between two people in a block.
export default function PublicProfile() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const { isAuthenticated, user: authUser } = /** @type {any} */ (useAuth());
  const me = isAuthenticated ? authUser : null;

  const { data: person, isLoading, isError } = useQuery({
    queryKey: ["publicProfile", id],
    queryFn: () => api.profiles.getPublic(id),
    retry: false,
    staleTime: 60 * 1000,
  });

  const [rel, setRel] = useState("none"); // none | pending | friends | self
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (!me?.id || !person) return;
    if (person.id === me.id) { setRel("self"); return; }
    let active = true;
    (async () => {
      try {
        const [sent, received] = await Promise.all([
          api.entities.FriendRequest.filter({ sender_email: me.email }),
          api.entities.FriendRequest.filter({ receiver_email: me.email }),
        ]);
        const edge = [...sent, ...received].find((r) => r.sender_id === person.id || r.receiver_id === person.id);
        if (active) setRel(edge ? (edge.status === "accepted" ? "friends" : edge.status === "pending" ? "pending" : "none") : "none");
      } catch { /* leave as none */ }
    })();
    return () => { active = false; };
  }, [me?.id, me?.email, person]);

  async function addFriend() {
    setSending(true);
    try {
      await api.entities.FriendRequest.create({
        sender_email: me.email,
        receiver_id: person.id,
        status: "pending",
      });
      setRel("pending");
      queryClient.invalidateQueries({ queryKey: ["friendsData"] });
      toast({ title: "Friend request sent" });
    } catch (e) {
      toast({ title: e?.message || "Couldn't send the request", variant: "destructive" });
    }
    setSending(false);
  }

  if (isLoading) return <LoadingSpinner fullScreen />;
  if (isError || !person) return (
    <div className="max-w-lg mx-auto px-4 pt-20 text-center">
      <h2 className="font-heading font-bold text-lg mb-2">Profile not found</h2>
      <p className="text-sm text-muted-foreground mb-6">This profile doesn&apos;t exist or is no longer available.</p>
      <Button onClick={() => navigate(me ? "/" : "/guest")}>{me ? "Go home" : "See what's on"}</Button>
    </div>
  );

  const firstName = person.full_name.split(" ")[0];
  const joined = person.created_date ? moment(person.created_date) : null;
  const chip = "inline-flex items-center gap-1.5 h-8 px-3 rounded-full bg-secondary border border-border text-[13px] font-medium max-w-full";
  const stats = [
    { label: "Nights out", value: person.stats.nights_out, grad: "bg-[linear-gradient(120deg,hsl(270_90%_65%),hsl(300_85%_62%)_60%,hsl(320_90%_62%))]" },
    { label: "Friends", value: person.stats.friends, grad: "bg-[linear-gradient(120deg,hsl(190_90%_60%),hsl(250_90%_72%))]" },
    { label: "Hosted", value: person.stats.hosted, grad: "bg-[linear-gradient(120deg,hsl(40_95%_62%),hsl(320_90%_66%))]" },
  ];

  return (
    <div className={`relative max-w-lg mx-auto ${me ? "pb-10" : "pb-32"}`}>
      <div className="pointer-events-none absolute inset-x-0 top-0 h-[520px] overflow-hidden" aria-hidden="true">
        <div className="absolute w-[420px] h-[420px] -top-[150px] -left-[170px] rounded-full bg-[radial-gradient(circle,hsl(270_90%_65%/0.45),transparent_65%)] animate-blob motion-reduce:animate-none" />
        <div className="absolute w-[380px] h-[380px] top-[60px] -right-[200px] rounded-full bg-[radial-gradient(circle,hsl(320_90%_62%/0.28),transparent_65%)] animate-blob-reverse motion-reduce:animate-none" />
      </div>

      <div className="relative px-[18px]">
        <div className="flex items-center justify-between pt-4 pb-3">
          {me ? (
            <button type="button" onClick={() => (window.history.length > 1 ? navigate(-1) : navigate("/"))} aria-label="Back"
              className="w-[38px] h-[38px] rounded-xl grid place-items-center bg-secondary/80 border border-border">
              <ArrowLeft className="w-[18px] h-[18px]" />
            </button>
          ) : <SignedOutTopBar />}
        </div>

        <div className="flex flex-col items-center text-center pt-3">
          <div className="relative w-[108px] h-[108px]">
            <div className="absolute inset-0 rounded-full bg-[conic-gradient(from_0deg,hsl(270_90%_65%),hsl(320_90%_62%),hsl(190_90%_60%),hsl(270_90%_65%))] animate-[spin_6s_linear_infinite] motion-reduce:animate-none" />
            <Avatar src={person.profile_picture} name={person.full_name} look={person.avatar_look || ""} size="w-[100px] h-[100px]" textClass="text-[38px] font-heading font-bold text-white"
              className="absolute inset-1 border-[3px] border-background bg-[linear-gradient(140deg,hsl(270_70%_45%),hsl(320_70%_45%))]" enlargeable />
          </div>
          <h1 className="mt-3.5 font-heading font-bold text-[28px] leading-[1.1] tracking-tight break-words max-w-full">{person.full_name}</h1>
          {(person.location || joined) && (
            <p className="mt-1.5 text-sm text-muted-foreground flex items-center justify-center gap-1.5 flex-wrap">
              {person.location && <><MapPin className="w-3.5 h-3.5" /><span>{person.location}</span></>}
              {person.location && joined && <span aria-hidden="true">·</span>}
              {joined && <span>on DoorMan since {joined.format("MMM YYYY")}</span>}
            </p>
          )}
          {(person.instagram || person.snapchat) && (
            <div className="flex gap-2 mt-3.5 flex-wrap justify-center max-w-full">
              {person.instagram && (
                <a href={`https://instagram.com/${encodeURIComponent(person.instagram)}`} target="_blank" rel="noopener noreferrer" className={`${chip} text-[hsl(330_90%_72%)]`}>
                  <Instagram className="w-[15px] h-[15px] shrink-0" /><span className="truncate">@{person.instagram}</span>
                </a>
              )}
              {person.snapchat && (
                <a href={`https://www.snapchat.com/add/${encodeURIComponent(person.snapchat)}`} target="_blank" rel="noopener noreferrer" className={`${chip} text-[hsl(52_95%_60%)]`}>
                  <Ghost className="w-[15px] h-[15px] shrink-0" /><span className="truncate">@{person.snapchat}</span>
                </a>
              )}
            </div>
          )}

          {me && (rel === "self" ? (
            <Link to="/profile" className="inline-flex items-center gap-1.5 mt-4 h-[38px] px-[18px] rounded-full bg-white text-[#0b0b10] font-semibold text-sm">
              <Pencil className="w-[15px] h-[15px]" /> This is you · Edit profile
            </Link>
          ) : rel === "friends" ? (
            <span className="inline-flex items-center gap-1.5 mt-4 h-[38px] px-[18px] rounded-full bg-secondary border border-border font-semibold text-sm">
              <Check className="w-[15px] h-[15px] text-[hsl(160_70%_50%)]" /> Friends
            </span>
          ) : rel === "pending" ? (
            <span className="inline-flex items-center gap-1.5 mt-4 h-[38px] px-[18px] rounded-full bg-secondary border border-border font-semibold text-sm text-muted-foreground">
              <Clock className="w-[15px] h-[15px]" /> Request sent
            </span>
          ) : (
            <button type="button" onClick={addFriend} disabled={sending}
              className="inline-flex items-center gap-1.5 mt-4 h-[38px] px-[18px] rounded-full font-semibold text-sm text-white bg-[linear-gradient(120deg,hsl(270_90%_65%),hsl(300_85%_62%)_60%,hsl(320_90%_62%))] disabled:opacity-60 active:scale-95 transition-transform">
              <UserPlus className="w-[15px] h-[15px]" /> {sending ? "Sending…" : "Add friend"}
            </button>
          ))}
        </div>

        <div className="grid grid-cols-3 mt-[22px] rounded-[20px] bg-card/80 border border-border">
          {stats.map((s, i) => (
            <div key={s.label} className={`relative pt-3.5 pb-3 px-1.5 text-center ${i ? "before:absolute before:left-0 before:top-[18px] before:bottom-[18px] before:w-px before:bg-border" : ""}`}>
              <b className={`block font-heading font-bold text-[26px] leading-none bg-clip-text text-transparent ${s.grad}`}>{s.value}</b>
              <span className="block mt-1.5 text-[11px] font-semibold tracking-[0.06em] uppercase text-muted-foreground">{s.label}</span>
            </div>
          ))}
        </div>
      </div>

      {!me && (
        <SignupBar picture={person.profile_picture} name={person.full_name}
          title={`Add ${firstName} on DoorMan`} subtitle="See where your friends are going out" />
      )}
    </div>
  );
}
