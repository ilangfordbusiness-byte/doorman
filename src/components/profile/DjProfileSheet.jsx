import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { api } from "@/api/data";
import { useToast } from "@/components/ui/use-toast";
import FloatField from "@/components/FloatField";
import ProfileSheet from "./ProfileSheet";

const FIELDS = ["bio", "booking_email", "music_link", "genres"];

// The DJ profile fields (all optional, all clearable): bio, booking email,
// music link and genres. They make up the public DJ page (/dj/<id>), which the
// sheet links to once any of them is filled in.
export default function DjProfileSheet({ open, onOpenChange, user, onSaved }) {
  const { toast } = useToast();
  const [values, setValues] = useState({ bio: "", booking_email: "", music_link: "", genres: "" });
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open || !user) return;
    setValues(/** @type {any} */ (Object.fromEntries(FIELDS.map((k) => [k, user[k] || ""]))));
    setError("");
  }, [open, user]);

  const set = (k) => (e) => setValues((v) => ({ ...v, [k]: e.target.value }));
  const hasDjInfo = FIELDS.some((k) => user?.[k]);

  async function save(e) {
    e.preventDefault();
    const patch = {};
    for (const k of FIELDS) {
      const next = values[k].trim() || null;
      if (next !== (user[k] || null)) patch[k] = next;
    }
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
      toast({ title: "DJ profile saved" });
    } catch (err) {
      setError(err?.message || "Couldn't save your DJ profile. Try again.");
    }
    setSaving(false);
  }

  return (
    <ProfileSheet open={open} onOpenChange={onOpenChange} title="DJ profile" dismissible={!saving}
      description="Hosts can book you from your DJ page. Everything here is optional.">
      <form onSubmit={save} noValidate>
        <div className="relative mb-2.5">
          <textarea
            id="dj-bio"
            value={values.bio}
            onChange={set("bio")}
            maxLength={300}
            rows={4}
            placeholder="A short bio: your sound, where you've played"
            className="w-full rounded-2xl bg-secondary border border-[hsl(240_10%_16%)] px-[14px] pt-[26px] pb-2.5 text-[16px] text-foreground outline-none resize-none placeholder:text-[hsl(240_8%_40%)] focus:border-primary focus:shadow-[0_0_0_4px_hsl(270_90%_65%/0.18)] transition-[border-color,box-shadow]"
          />
          <label htmlFor="dj-bio" className="absolute left-[15px] top-2 text-[11.5px] font-medium text-[hsl(240_8%_55%)] pointer-events-none">Bio</label>
          <span className="absolute right-3.5 bottom-2.5 text-[11px] text-muted-foreground">{values.bio.length}/300</span>
        </div>
        <FloatField id="dj-genres" label="Genres (House, Techno, Disco)" className="mb-2.5"
          value={values.genres} onChange={set("genres")} />
        <FloatField id="dj-music" label="Music link (SoundCloud, Spotify)" className="mb-2.5" type="url"
          autoCapitalize="none" autoCorrect="off" value={values.music_link} onChange={set("music_link")} />
        <FloatField id="dj-booking" label="Booking email" type="email"
          autoCapitalize="none" autoCorrect="off" value={values.booking_email} onChange={set("booking_email")} />

        {error && <p className="text-sm text-destructive mt-3 px-1" role="alert">{error}</p>}

        <button type="submit" disabled={saving}
          className="w-full h-[54px] mt-5 rounded-2xl font-bold text-[15.5px] text-white bg-[linear-gradient(120deg,hsl(270_90%_65%),hsl(300_85%_62%)_60%,hsl(320_90%_62%))] shadow-[0_10px_30px_-10px_hsl(270_90%_60%/0.8)] active:scale-[0.99] transition-transform disabled:opacity-60">
          {saving ? "Saving…" : "Save"}
        </button>
        {hasDjInfo && user?.id && (
          <Link to={`/dj/${user.id}`} onClick={() => onOpenChange(false)}
            className="mt-3 flex items-center justify-center gap-1.5 text-sm font-semibold text-[hsl(270_90%_75%)]">
            View my DJ page <ArrowRight className="w-4 h-4" />
          </Link>
        )}
      </form>
    </ProfileSheet>
  );
}
