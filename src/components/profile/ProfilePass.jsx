import Avatar from "@/components/Avatar";
import { QrCode } from "lucide-react";

// The guest pass card from sign-up, at the top of the edit sheet: it shows the
// name and handle as they are being typed.
export default function ProfilePass({ name, instagram, picture, look = "" }) {
  const shownName = name.trim() || "Your name";
  const handle = instagram.trim().replace(/^@/, "");
  return (
    <div className="rounded-[22px] p-px bg-[linear-gradient(135deg,hsl(270_90%_70%),hsl(320_90%_62%)_50%,hsl(200_90%_60%))]" aria-hidden="true">
      <div className="relative overflow-hidden rounded-[21px] p-4 flex items-center gap-3.5 bg-[radial-gradient(120%_140%_at_0%_0%,hsl(270_60%_18%),hsl(240_20%_6%)_60%)]">
        <div className="absolute w-[140px] h-[140px] -right-10 -top-[60px] rounded-full bg-[radial-gradient(circle,hsl(320_90%_60%/0.3),transparent_70%)]" />
        <Avatar src={picture} name={name.trim() || "?"} look={look} size="w-[54px] h-[54px]" textClass="text-xl" className="relative shrink-0" />
        <div className="relative min-w-0 flex-1">
          <p className="text-[10px] font-bold tracking-[0.18em] text-[hsl(270_90%_78%)]">GUEST PASS</p>
          <p className={`font-heading font-bold text-[18px] leading-tight truncate mt-0.5 ${name.trim() ? "" : "text-[hsl(240_8%_45%)]"}`}>{shownName}</p>
          <p className={`text-[13px] mt-0.5 truncate ${handle ? "text-[hsl(240_8%_55%)]" : "text-[hsl(240_8%_40%)]"}`}>@{handle || "yourhandle"}</p>
        </div>
        <div className="relative w-11 h-11 rounded-[10px] bg-white grid place-items-center shrink-0">
          <QrCode className="w-6 h-6 text-black" strokeWidth={2.2} />
        </div>
      </div>
    </div>
  );
}
