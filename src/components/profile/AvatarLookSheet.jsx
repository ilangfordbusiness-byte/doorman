import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { api } from "@/api/data";
import { useToast } from "@/components/ui/use-toast";
import Avatar from "@/components/Avatar";
import { COLOURWAYS, STYLES, parseLook, resolveLook } from "@/lib/avatarLook";
import { setLook } from "@/lib/profilePictureStore";
import ProfileSheet from "./ProfileSheet";

// Pick the colourway and style of your initials avatar, the picture everyone
// sees while you have no profile photo. Starts from your saved look, or the
// one picked for you from your name. `onSaved` gets the updated user.
export default function AvatarLookSheet({ open, onOpenChange, user, onSaved }) {
  const { toast } = useToast();
  const [colourway, setColourway] = useState(COLOURWAYS[0].id);
  const [style, setStyle] = useState(STYLES[0].id);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open || !user) return;
    const now = resolveLook(user.avatar_look, user.full_name || user.email);
    setColourway(now.colourway.id);
    setStyle(now.style.id);
    setError("");
  }, [open, user]);

  const picked = `${colourway}:${style}`;
  const name = user?.full_name || user?.email || "";

  async function save() {
    if (picked === user?.avatar_look) return onOpenChange(false);
    setSaving(true);
    setError("");
    try {
      const updated = await api.auth.updateMe({ avatar_look: picked });
      setLook(user.email, picked);
      onSaved(updated);
      onOpenChange(false);
      toast({ title: "Colours saved" });
    } catch (err) {
      setError(err?.message || "Couldn't save your colours. Try again.");
    }
    setSaving(false);
  }

  const colourLabel = parseLook(picked)?.colourway.label;

  return (
    <ProfileSheet open={open} onOpenChange={onOpenChange} title="Profile colours" dismissible={!saving}
      description={user?.profile_picture
        ? "Shown when you have no profile photo."
        : "Everyone sees this until you add a profile photo."}>
      <div className="flex justify-center py-2">
        <Avatar name={name} look={picked} size="w-[100px] h-[100px]" textClass="text-[38px]" />
      </div>

      <p className="text-[11px] font-bold tracking-[0.12em] uppercase text-muted-foreground mt-4 mb-2 px-1">
        Colour <span className="normal-case tracking-normal font-medium text-foreground">· {colourLabel}</span>
      </p>
      <div className="grid grid-cols-8 gap-2 px-1" role="radiogroup" aria-label="Colour">
        {COLOURWAYS.map((c) => {
          const on = c.id === colourway;
          return (
            <button key={c.id} type="button" role="radio" aria-checked={on} aria-label={c.label} title={c.label}
              onClick={() => setColourway(c.id)}
              className={`w-full max-w-10 aspect-square mx-auto rounded-full grid place-items-center border-2 transition-transform active:scale-95 ${on ? "border-white" : "border-transparent"}`}
              style={{ background: `linear-gradient(135deg, ${c.a}, ${c.b})` }}>
              {on && <Check className="w-4 h-4 drop-shadow" style={{ color: c.ink }} aria-hidden="true" />}
            </button>
          );
        })}
      </div>

      <p className="text-[11px] font-bold tracking-[0.12em] uppercase text-muted-foreground mt-5 mb-2 px-1">Style</p>
      <div className="grid grid-cols-4 gap-2" role="radiogroup" aria-label="Style">
        {STYLES.map((s) => {
          const on = s.id === style;
          return (
            <button key={s.id} type="button" role="radio" aria-checked={on} onClick={() => setStyle(s.id)}
              className={`rounded-xl border py-2.5 flex flex-col items-center gap-2 text-xs bg-secondary/60 transition-colors ${on ? "border-primary" : "border-border"}`}>
              <Avatar name={name} look={`${colourway}:${s.id}`} size="w-9 h-9" textClass="text-xs" />
              {s.label}
            </button>
          );
        })}
      </div>

      {error && <p className="text-sm text-destructive mt-3 px-1" role="alert">{error}</p>}

      <button type="button" onClick={save} disabled={saving}
        className="w-full h-[54px] mt-5 rounded-2xl font-bold text-[15.5px] text-white bg-[linear-gradient(120deg,hsl(270_90%_65%),hsl(300_85%_62%)_60%,hsl(320_90%_62%))] shadow-[0_10px_30px_-10px_hsl(270_90%_60%/0.8)] active:scale-[0.99] transition-transform disabled:opacity-60">
        {saving ? "Saving…" : "Save"}
      </button>
    </ProfileSheet>
  );
}
