import { useEffect, useState } from "react";
import { Lock } from "lucide-react";
import { api } from "@/api/data";
import { useToast } from "@/components/ui/use-toast";
import FloatField from "@/components/FloatField";
import PhoneInput from "@/components/PhoneInput";
import ProfileSheet from "./ProfileSheet";
import ProfilePass from "./ProfilePass";

const MUTED = "text-[hsl(240_8%_55%)]";
const handleOf = (v) => String(v || "").trim().replace(/^@+/, "");

// Edit profile: name, Instagram, Snapchat and location (shown on the profile),
// phone (private) and the email (read-only). Snapchat and location can be
// cleared. Only the fields that changed are sent. `onSaved` gets the updated
// user.
export default function EditProfileSheet({ open, onOpenChange, user, onSaved }) {
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [instagram, setInstagram] = useState("");
  const [snapchat, setSnapchat] = useState("");
  const [location, setLocation] = useState("");
  const [phone, setPhone] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  // Start from the saved profile each time the sheet opens.
  useEffect(() => {
    if (!open || !user) return;
    setName(user.full_name || "");
    setInstagram(handleOf(user.instagram));
    setSnapchat(handleOf(user.snapchat));
    setLocation(user.location || "");
    setPhone(user.phone || "");
    setError("");
  }, [open, user]);

  async function save(e) {
    e.preventDefault();
    const next = {
      full_name: name.trim(),
      instagram: handleOf(instagram),
      snapchat: handleOf(snapchat) || null,
      location: location.trim() || null,
      phone: String(phone || "").trim(),
    };
    const was = {
      full_name: user.full_name || "",
      instagram: handleOf(user.instagram),
      snapchat: handleOf(user.snapchat) || null,
      location: user.location || null,
      phone: user.phone || "",
    };
    // As before the redesign: the name is always needed, and a phone number or
    // Instagram handle can be changed but not removed. Older and Google
    // accounts may have neither yet; that never blocks saving the rest.
    if (!next.full_name) return setError("Please enter your name.");
    if (!next.instagram && was.instagram) return setError("Please enter your Instagram handle.");
    if (!next.phone && was.phone) return setError("Please enter your phone number.");
    const patch = Object.fromEntries(Object.entries(next).filter(([k, v]) => v !== was[k]));
    if (!Object.keys(patch).length) {
      onOpenChange(false);
      return;
    }

    setSaving(true);
    setError("");
    try {
      const updated = await api.auth.updateMe(patch);
      onSaved(updated);
      onOpenChange(false);
      toast({ title: "Profile saved" });
    } catch (err) {
      setError(err?.message || "Couldn't save your profile. Try again.");
    }
    setSaving(false);
  }

  return (
    <ProfileSheet open={open} onOpenChange={onOpenChange} title="Edit profile" dismissible={!saving}>
      <form onSubmit={save} noValidate>
        <ProfilePass name={name} instagram={instagram} picture={user?.profile_picture} look={user?.avatar_look || ""} />

        <FloatField id="edit-name" label="Name (hosts see this on the guestlist)" className="mt-4 mb-2.5"
          autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
        <div className="grid grid-cols-2 gap-2.5 mb-2.5">
          <FloatField id="edit-instagram" label="Instagram" inputClassName="pl-[30px]"
            autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            value={instagram} onChange={(e) => setInstagram(e.target.value.replace(/^@+/, ""))}>
            {/* The @ shows with the text, once the label has moved up. */}
            <span aria-hidden="true" className={`absolute left-[15px] top-[23px] text-[16px] leading-[26px] ${MUTED} pointer-events-none opacity-0 transition-opacity peer-focus:opacity-100 peer-[:not(:placeholder-shown)]:opacity-100`}>@</span>
          </FloatField>
          <FloatField id="edit-snapchat" label="Snapchat" inputClassName="pl-[30px]"
            autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            value={snapchat} onChange={(e) => setSnapchat(e.target.value.replace(/^@+/, ""))}>
            <span aria-hidden="true" className={`absolute left-[15px] top-[23px] text-[16px] leading-[26px] ${MUTED} pointer-events-none opacity-0 transition-opacity peer-focus:opacity-100 peer-[:not(:placeholder-shown)]:opacity-100`}>@</span>
          </FloatField>
        </div>
        <FloatField id="edit-location" label="Location (city)" className="mb-2.5"
          autoComplete="address-level2" value={location} onChange={(e) => setLocation(e.target.value)} maxLength={100} />

        <p className="text-[11px] font-bold tracking-[0.12em] uppercase text-muted-foreground mt-5 mb-2 px-1">Private</p>
        <PhoneInput id="edit-phone" value={phone} onChange={setPhone}
          className="h-14 mb-2.5 rounded-2xl bg-secondary border-[hsl(240_10%_16%)]" />
        <FloatField id="edit-email" label="Email" value={user?.email || ""} disabled readOnly>
          <Lock className="absolute right-4 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" aria-hidden="true" />
        </FloatField>
        <p className={`flex gap-2 items-start text-[12.5px] leading-[1.45] ${MUTED} px-1 mt-2.5`}>
          <Lock className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
          Your phone and email never show on your profile. Hosts of events you join can see your phone.
        </p>

        {error && <p className="text-sm text-destructive mt-3 px-1" role="alert">{error}</p>}

        <button type="submit" disabled={saving}
          className="w-full h-[54px] mt-5 rounded-2xl font-bold text-[15.5px] text-white bg-[linear-gradient(120deg,hsl(270_90%_65%),hsl(300_85%_62%)_60%,hsl(320_90%_62%))] shadow-[0_10px_30px_-10px_hsl(270_90%_60%/0.8)] active:scale-[0.99] transition-transform disabled:opacity-60">
          {saving ? "Saving…" : "Save"}
        </button>
      </form>
    </ProfileSheet>
  );
}
