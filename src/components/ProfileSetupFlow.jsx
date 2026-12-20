import { useState, useRef } from "react";
import { api } from "@/api/data";
import { User, Phone, Instagram, Camera, ChevronRight, Image } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import PhoneInput from "@/components/PhoneInput";
import ProfilePictureEditor from "@/components/ProfilePictureEditor";
import { normalizePhone } from "@/lib/phone";
import { ORDER, avatarPromptDue, firstMissing } from "@/lib/profileSetup";

// The onboarding screens (name, phone, Instagram, photo). Loaded lazily by
// PhoneSetupGate only for users with a step left, so everyone else never
// downloads the phone library or the photo editor. `me` is the profile the
// app already loaded at sign-in; rules live in lib/profileSetup.js.
// The guestlist link uses it too: `photo={false}` leaves the picture for later,
// `onDone` runs after the last step, `note` is a line above the title.


export default function ProfileSetupFlow({ me, children = null, photo = true, onDone = undefined, note = "" }) {
  const wantAvatar = photo && avatarPromptDue(me);
  const nameParts = (me?.full_name || "").trim().split(/\s+/);
  const [step, setStep] = useState(() => firstMissing(me, wantAvatar));
  // The fields missing at first load, for the "Step x of y" counter.
  const [steps] = useState(() => ORDER.filter((s) => {
    if (s === "name") return firstMissing(me, wantAvatar) === "name";
    if (s === "phone") return !me?.phone;
    if (s === "instagram") return !me?.instagram;
    if (s === "avatar") return wantAvatar && !me?.profile_picture;
    return false;
  }));
  const [firstName, setFirstName] = useState(nameParts[0] || "");
  const [lastName, setLastName] = useState(nameParts.slice(1).join(" ") || "");
  const [phone, setPhone] = useState("");
  const [instagram, setInstagram] = useState("");
  const [photoFile, setPhotoFile] = useState(null);
  const [saving, setSaving] = useState(false);
  const [includeAvatar, setIncludeAvatar] = useState(wantAvatar);
  const fileRef = useRef(null);
  const cameraRef = useRef(null);

  async function advance(patch) {
    setSaving(true);
    try {
      const updated = await api.auth.updateMe(patch);
      const next = firstMissing(updated, includeAvatar);
      if (!next) await onDone?.();
      setStep(next);
    } finally {
      setSaving(false);
    }
  }

  const saveName = () => {
    if (!firstName.trim() || !lastName.trim()) return;
    advance({ full_name: `${firstName.trim()} ${lastName.trim()}` });
  };
  const savePhone = () => {
    if (!phone.trim()) return;
    advance({ phone: normalizePhone(phone) });
  };
  const saveInstagram = () => {
    if (!instagram.trim()) return;
    advance({ instagram: instagram.trim().replace(/^@/, "") });
  };
  const saveAvatar = async (fileUrl) => {
    setPhotoFile(null);
    await advance({ profile_picture: fileUrl });
  };
  // "Later": persist the dismissal on the profile and release the gate. Not via
  // advance(), since firstMissing() would still report the (empty) avatar step;
  // avatar is last in ORDER so nothing else can be pending here.
  const dismissAvatar = async () => {
    setSaving(true);
    try {
      await api.auth.updateMe({ avatar_prompt_dismissed_at: new Date().toISOString() });
      setIncludeAvatar(false);
      await onDone?.();
      setStep(null);
    } finally {
      setSaving(false);
    }
  };

  if (!step) return children;

  const counter = steps.length > 1 ? `Step ${steps.indexOf(step) + 1} of ${steps.length}` : null;

  // `skip` (optional steps only) adds a corner Skip button and an "Optional" tag.
  function shell(icon, iconWrap, title, subtitle, body, skip) {
    return (
      <div className="fixed inset-0 overflow-y-auto bg-background screen-scroll">
        <div className="relative screen-fill flex flex-col items-center justify-center px-6 py-8">
        {skip && (
          <button type="button" onClick={skip} disabled={saving}
            className="absolute top-4 right-5 h-9 px-4 rounded-full bg-white/10 border border-white/15 text-sm font-semibold text-foreground hover:bg-white/15 transition-colors disabled:opacity-50">
            Skip
          </button>
        )}
        <div className="w-full max-w-sm">
          <div className="flex items-center gap-2 mb-8 justify-center">
            <img src="/logo-256.png" alt="DoorMan" className="w-12 h-12 object-contain" />
            <span className="font-heading font-bold text-white text-2xl">DoorMan</span>
          </div>
          <div className={`w-12 h-12 rounded-2xl flex items-center justify-center mb-5 mx-auto ${iconWrap}`}>
            {icon}
          </div>
          {note && <p role="status" className="text-sm font-semibold text-emerald-400 text-center mb-2">{note}</p>}
          {skip ? (
            <div className="flex items-center justify-center gap-2 mb-1">
              <h1 className="font-heading font-bold text-2xl text-center">{title}</h1>
              <span className="rounded-full bg-white/10 text-muted-foreground text-[11px] font-semibold px-2 py-0.5">Optional</span>
            </div>
          ) : (
            <h1 className="font-heading font-bold text-2xl text-center mb-1">{title}</h1>
          )}
          <p className="text-muted-foreground text-sm text-center mb-7">{subtitle}</p>
          {body}
          {counter && <p className="text-xs text-muted-foreground text-center mt-4">{counter}</p>}
        </div>
        </div>
      </div>
    );
  }

  if (step === "name") {
    return shell(
      <User className="w-6 h-6 text-primary" />, "bg-primary/15",
      "Welcome!", "Let's set up your profile. What's your name?",
      <>
        <div className="space-y-3 mb-5">
          <Input placeholder="First name" value={firstName} onChange={(e) => setFirstName(e.target.value)}
            className="bg-secondary/50 border-border h-12 rounded-xl" autoFocus
            onKeyDown={(e) => e.key === "Enter" && saveName()} />
          <Input placeholder="Last name" value={lastName} onChange={(e) => setLastName(e.target.value)}
            className="bg-secondary/50 border-border h-12 rounded-xl"
            onKeyDown={(e) => e.key === "Enter" && saveName()} />
        </div>
        <Button className="w-full h-12 rounded-xl font-semibold text-base gap-2" onClick={saveName}
          disabled={saving || !firstName.trim() || !lastName.trim()}>
          {saving ? "Saving..." : "Continue"} {!saving && <ChevronRight className="w-4 h-4" />}
        </Button>
      </>
    );
  }

  if (step === "phone") {
    return shell(
      <Phone className="w-6 h-6 text-emerald-400" />, "bg-emerald-500/15",
      "Your phone number", "Hosts and staff use your number to find you on the guestlist.",
      <>
        <div className="mb-5">
          <PhoneInput value={phone} onChange={setPhone} className="h-12" autoFocus onEnter={savePhone} />
        </div>
        <Button className="w-full h-12 rounded-xl font-semibold text-base gap-2" onClick={savePhone}
          disabled={saving || !phone.trim()}>
          {saving ? "Saving..." : "Continue"} {!saving && <ChevronRight className="w-4 h-4" />}
        </Button>
      </>
    );
  }

  if (step === "instagram") {
    return shell(
      <Instagram className="w-6 h-6 text-pink-400" />, "bg-pink-500/15",
      "Your Instagram", "So friends and hosts can recognise and find you.",
      <>
        <div className="relative mb-5">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">@</span>
          <Input placeholder="yourhandle" value={instagram}
            autoCapitalize="none" autoCorrect="off" spellCheck={false}
            onChange={(e) => setInstagram(e.target.value.replace(/^@/, ""))}
            className="bg-secondary/50 border-border h-12 rounded-xl pl-8" autoFocus
            onKeyDown={(e) => e.key === "Enter" && saveInstagram()} />
        </div>
        <Button className="w-full h-12 rounded-xl font-semibold text-base gap-2" onClick={saveInstagram}
          disabled={saving || !instagram.trim()}>
          {saving ? "Saving..." : "Continue"} {!saving && <ChevronRight className="w-4 h-4" />}
        </Button>
      </>
    );
  }

  // avatar
  return shell(
    <Camera className="w-6 h-6 text-primary" />, "bg-primary/15",
    "Add a profile picture", "Helps friends and hosts recognise you. You can add one later from your profile.",
    <>
      <input ref={fileRef} type="file" accept="image/*" className="hidden"
        onChange={(e) => { const f = e.target.files?.[0]; if (f) setPhotoFile(f); e.target.value = ""; }} />
      <input ref={cameraRef} type="file" accept="image/*" capture="user" className="hidden"
        onChange={(e) => { const f = e.target.files?.[0]; if (f) setPhotoFile(f); e.target.value = ""; }} />
      <Button className="w-full h-12 rounded-xl font-semibold text-base gap-2" onClick={() => fileRef.current?.click()}
        disabled={saving}>
        <Image className="w-4 h-4" /> {saving ? "Saving..." : "Choose from photos"}
      </Button>
      <Button variant="outline" className="w-full h-12 rounded-xl font-semibold text-base gap-2 mt-2"
        onClick={() => cameraRef.current?.click()} disabled={saving}>
        <Camera className="w-4 h-4" /> Take a photo
      </Button>
      <Button variant="ghost" className="w-full h-12 rounded-xl font-semibold text-base mt-2 bg-white/[0.06] text-foreground/85 hover:bg-white/10"
        onClick={dismissAvatar} disabled={saving}>
        Skip for now
      </Button>
      {photoFile && (
        <ProfilePictureEditor file={photoFile} onSave={saveAvatar} onClose={() => setPhotoFile(null)} />
      )}
    </>,
    dismissAvatar
  );
}
