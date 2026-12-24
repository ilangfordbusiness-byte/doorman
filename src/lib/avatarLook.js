// The initials avatar a person gets when they have no profile photo: two
// letters in one of the DoorMan colourways and styles.
//
// A look is stored on the profile as "<colourway>:<style>" (profiles.avatar_look,
// checked by the database). Without one, a person gets a look picked from their
// name, so it is random across people but the same on every screen and visit.
//
// No imports: the unit tests load this file as it is.

export const COLOURWAYS = [
  { id: "doorman", label: "DoorMan", a: "#8b5cf6", b: "#22d3ee", ink: "#ffffff" },
  { id: "afterparty", label: "Afterparty", a: "#7c3aed", b: "#d946ef", ink: "#ffffff" },
  { id: "sunset", label: "Sunset", a: "#ec4899", b: "#f97316", ink: "#ffffff" },
  { id: "laser", label: "Laser", a: "#22d3ee", b: "#10b981", ink: "#032a2a" },
  { id: "ultraviolet", label: "Ultraviolet", a: "#4338ca", b: "#a855f7", ink: "#ffffff" },
  { id: "flamingo", label: "Flamingo", a: "#f472b6", b: "#e11d48", ink: "#ffffff" },
  { id: "ice", label: "Ice", a: "#38bdf8", b: "#a5f3fc", ink: "#05202e" },
  { id: "gold", label: "Gold room", a: "#f59e0b", b: "#ec4899", ink: "#2a1300" },
];

export const STYLES = [
  { id: "gradient", label: "Gradient" },
  { id: "neon", label: "Neon" },
  { id: "glass", label: "Glass" },
  { id: "spotlight", label: "Spotlight" },
];

const DARK = "#0b0b12";

// Two letters for a name: the first letters of the first and last words
// ("Alex Morgan" -> "AM"), or the first two letters of a single word
// ("Mo" -> "MO"). An email address (shown when there is no name) uses the
// part before the @ split on . _ - + ("sam.taylor@..." -> "ST").
export function initialsFor(name) {
  let s = String(name ?? "").trim().replace(/\s*\(\d+ of \d+\)$/, "");
  if (/^[^\s@]+@[^\s@]+$/.test(s)) s = s.split("@")[0].replace(/[._+-]+/g, " ");
  const words = s.split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ""))
    .filter(Boolean);
  if (!words.length) return "?";
  const first = Array.from(words[0]);
  const letters = words.length === 1
    ? first.slice(0, 2).join("")
    : first[0] + Array.from(words[words.length - 1])[0];
  return letters.toLocaleUpperCase();
}

// FNV-1a: a small stable hash, so a seed always gives the same look.
function hash(str) {
  let h = 0x811c9dc5;
  for (const ch of str) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// The look a person gets before they pick one, from their name (or email).
export function defaultLook(seed) {
  const key = String(seed ?? "").trim().toLowerCase().replace(/\s*\(\d+ of \d+\)$/, "").replace(/\s+/g, " ");
  const h = hash(key || "?");
  return `${COLOURWAYS[h % COLOURWAYS.length].id}:${STYLES[(h >>> 8) % STYLES.length].id}`;
}

// A stored look string if it is a valid one, else null.
export function parseLook(look) {
  const parts = String(look ?? "").split(":");
  if (parts.length !== 2) return null;
  const [c, s] = parts;
  const colourway = COLOURWAYS.find((x) => x.id === c);
  const style = STYLES.find((x) => x.id === s);
  return colourway && style ? { colourway, style } : null;
}

// The look to draw: the person's own if valid, else the default for the seed.
export function resolveLook(look, seed) {
  return parseLook(look) || parseLook(defaultLook(seed));
}

// Inline styles for the circle that holds the letters. Sizes are in em, so
// rings and glows scale with the letters at every avatar size.
export function lookStyle(look) {
  const { colourway: c, style } = look;
  switch (style.id) {
    case "neon":
      return {
        background: DARK,
        boxShadow: `inset 0 0 0 0.09em ${c.a}, inset 0 0 0.45em ${c.b}66`,
        color: c.b,
        textShadow: `0 0 0.3em ${c.b}`,
      };
    case "glass":
      return {
        background: `linear-gradient(135deg, ${c.a}55, ${c.b}33), ${DARK}`,
        boxShadow: `inset 0 0 0 0.05em ${c.a}99`,
        color: "#ffffff",
      };
    case "spotlight":
      return {
        background: `radial-gradient(circle at 30% 25%, ${c.b}cc, ${c.a}66 45%, ${DARK} 80%)`,
        color: "#ffffff",
        textShadow: "0 0.04em 0.12em rgba(0,0,0,.45)",
      };
    default:
      return {
        background: `linear-gradient(135deg, ${c.a}, ${c.b})`,
        color: c.ink,
        textShadow: c.ink === "#ffffff" ? "0 0.04em 0.1em rgba(0,0,0,.3)" : "none",
      };
  }
}
