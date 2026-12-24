import { useState, useEffect, useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";
import { initialsFor, lookStyle, resolveLook } from "@/lib/avatarLook";
import { getLook, requestPictures, subscribe } from "@/lib/profilePictureStore";
import ImageLightbox from "./ImageLightbox";

// Reusable avatar: shows a profile picture when available, otherwise initials.
// If the image URL fails to actually load (broken link, expired, network
// failure), it falls back to the initials too.
//
// A person's initials are two letters in a DoorMan colourway and style
// (src/lib/avatarLook.js): the look they picked on their profile, else one
// picked from their name, so each person looks the same on every screen. A
// business keeps a single letter on the plain brand tint.
//
// Props:
//  - src:       image url
//  - name:      used for the initials, the default look and alt text
//  - email:     the person's email, to load the look they picked (only when
//               the initials are showing)
//  - look:      the person's look when the caller already has it ("" = none)
//  - kind:      "person" (default) or "business"
//  - size:      tailwind box size class (e.g. "w-10 h-10")
//  - rounded:   corner radius class (default "rounded-full")
//  - textClass: text sizing for the initials (e.g. "text-sm"); a colour in it
//               applies to businesses only
//  - className: overrides container styles (bg, border, etc.) via tailwind-merge
//  - enlargeable: when there's a real picture, tapping it opens a full-screen view
/**
 * @param {{ src?: string, name?: string, email?: string, look?: string, kind?: "person" | "business",
 *   size?: string, rounded?: string, textClass?: string, className?: string, enlargeable?: boolean }} props
 */
export default function Avatar({ src, name = "?", email = "", look, kind = "person", size = "w-10 h-10", rounded = "rounded-full", textClass = "text-sm", className = "", enlargeable = false }) {
  const [broken, setBroken] = useState(false);
  const [zoomed, setZoomed] = useState(false);

  // Re-attempt the image whenever the url changes.
  useEffect(() => { setBroken(false); }, [src]);

  const showImg = src && !broken;
  const canEnlarge = enlargeable && showImg;
  const isPerson = kind !== "business";

  // The look they picked, from the shared profile cache, only when it is
  // needed: a person showing initials whose caller did not pass one.
  const lookKey = isPerson && !showImg && look === undefined ? String(email || "").toLowerCase() : "";
  const storedLook = useSyncExternalStore(subscribe, () => getLook(lookKey), () => getLook(lookKey));
  useEffect(() => { if (lookKey) requestPictures([lookKey]); }, [lookKey]);

  let fallback;
  if (isPerson) {
    const label = name && name !== "?" ? name : email;
    fallback = (
      <span className={cn("absolute inset-0 rounded-[inherit] flex items-center justify-center font-bold font-heading leading-none tracking-wide", textClass)}
        style={lookStyle(resolveLook(look ?? storedLook, label))}>
        {initialsFor(label)}
      </span>
    );
  } else {
    const initial = (name || "?").trim()?.[0]?.toUpperCase() || "?";
    fallback = <span className={cn("font-bold text-primary font-heading", textClass)}>{initial}</span>;
  }

  return (
    <div className={cn(`${size} ${rounded} relative bg-primary/20 flex items-center justify-center flex-shrink-0 overflow-hidden`, className)}>
      {showImg ? (
        canEnlarge ? (
          <button type="button" onClick={() => setZoomed(true)} aria-label="View photo" className="w-full h-full cursor-zoom-in">
            <img src={src} alt={name} loading="lazy" decoding="async" className="w-full h-full object-cover" onError={() => setBroken(true)} />
          </button>
        ) : (
          // Lazy: in long lists (friends, people you may know) photos below
          // the screen load only when scrolled to.
          <img src={src} alt={name} loading="lazy" decoding="async" className="w-full h-full object-cover" onError={() => setBroken(true)} />
        )
      ) : fallback}
      {zoomed && <ImageLightbox src={src} alt={name} onClose={() => setZoomed(false)} />}
    </div>
  );
}
