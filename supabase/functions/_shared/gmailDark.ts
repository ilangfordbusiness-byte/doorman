// Gmail on iPhone, dark mode: pinned backgrounds, white main text through
// blend layers, mid-tone secondary text.
//
// The problem. The Gmail iPhone app in dark mode changes the lightness of
// every text colour, background colour and border colour, so our dark email
// came out white. It does not change background images (a gradient is one).
// Asking Gmail to leave the email alone (color-scheme "light only", tried
// first) keeps the colours but Gmail then draws its own white card around
// the email, so that tag must not come back.
//
// What this does to every outgoing email (called from withFooter in email.ts):
//   1. Backgrounds. Each element with a background colour gets a class, and a
//      rule repeats that colour as a gradient, which Gmail leaves alone.
//      A border is drawn by a second gradient under a transparent border.
//   2. Main text (white #ffffff and near-white #e8e8f0: titles, body copy,
//      the values in detail rows, button labels). The inline colour is not
//      changed, so every other mail app shows it as designed. Gmail turns it
//      near-black, so each piece of that text sits in two inline spans,
//      "screen" outside and "difference" inside (Rémi Parmentier's method,
//      which is documented for white text): the difference layer turns the
//      text white again and the screen layer lets the pinned background show.
//      Emoji and pictures stay outside the spans, because a difference layer
//      would turn their colours inside out.
//   3. Secondary text (subtitles, labels, footnotes, links, small print). A
//      blend layer would turn its hue, so its colour is changed, for every
//      mail app, to one of middle lightness, which stays about the same when
//      Gmail turns the lightness over.
//   4. The ticket QR is a picture and is never touched; its white surround is
//      pinned white, so the code keeps its quiet zone.
//
// Every rule starts with "u + .body", which matches only inside Gmail (the
// apps and the web). Where Gmail does not change colours (the web), the same
// rules leave white text white: white on black through the two layers is
// white. If Gmail drops the <style> block (it does for a non-Google account
// in the Gmail app), nothing is pinned or blended: the backgrounds turn white
// as they did before any fix, the main text turns near-black and the mid-tone
// text stays mid-tone, all readable on white.
//
// Known weak point: if Gmail ever keeps the spans' background but drops
// mix-blend-mode, the main text shows on bars. Only a real phone can check
// that; see the PR that added this.
//
// The auth emails (supabase/templates) are sent by Supabase Auth and do not
// pass through email.ts; scripts/treat-auth-templates.mjs stores the same
// treatment in those files.
//
// No imports: the unit tests and the scripts load this file under Node.

const HEX = /^#[0-9a-fA-F]{6}$/;
const PAGE = '#0a0a12'; // the fill behind an element that has a border but no background

// Text colours of middle lightness (HSL lightness near 50%), which come out
// about the same after Gmail turns the lightness over.
const MID = '#7c7c90';        // subtitles (was #b0b0c8)
const MID_LABEL = '#7a6aa6';  // labels, kickers, footnotes, text links (was #7a7a9a and the purples)
const MID_FAINT = '#6e6e82';  // small print (was #5a5a7a and #3a3a4a, which Gmail would make bright)
const TEXT: Record<string, string> = {
  '#b0b0c8': MID,
  '#7a7a9a': MID_LABEL, '#7c3aed': MID_LABEL, '#a78bfa': MID_LABEL,
  '#5a5a7a': MID_FAINT, '#3a3a4a': MID_FAINT,
};
// Main text: the colour stays, and Gmail gets the two blend spans around it.
const MAIN_TEXT = new Set(['#ffffff', '#e8e8f0']);
// Elements with no closing tag: they never hold text.
const VOID = new Set(['img', 'br', 'hr', 'meta', 'link', 'input', 'wbr']);

// An emoji with its modifiers and joined parts ("🗺️", "🙌🏽", "👨‍👩‍👧").
const EMOJI = /(\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*)/u;
const OPEN = '<span class="gbs"><span class="gbd">';
const CLOSE = '</span></span>';

// Text in the two blend spans; emoji and the white space around the text are
// left outside. The spans are inline and carry no box styles, so the layout
// does not move.
function blendText(text: string): string {
  return text.split(EMOJI).map((part, i) => {
    if (i % 2 === 1 || !/\S/.test(part)) return part; // an emoji, or only white space
    const [, lead, core, trail] = part.match(/^(\s*)([\s\S]*?)(\s*)$/) as RegExpMatchArray;
    return `${lead}${OPEN}${core}${CLOSE}${trail}`;
  }).join('');
}

type Found = { css: Map<string, string> };

function declarations(style: string): [string, string][] {
  return style.split(';').map((d) => {
    const i = d.indexOf(':');
    return i === -1 ? null : [d.slice(0, i).trim().toLowerCase(), d.slice(i + 1).trim()] as [string, string];
  }).filter((d): d is [string, string] => !!d && d[0] !== '');
}

const grad = (hex: string) => `linear-gradient(${hex},${hex})`;
const cls = (hex: string) => hex.slice(1).toLowerCase();

// The classes for one opening tag, from its inline style. Adds the matching
// rules to `found.css`. Returns the new style, the classes, and the text
// colour the tag asked for before any change ('' when it sets none).
function pinTag(tag: string, style: string, found: Found): { style: string; classes: string[]; color: string } {
  const decls = declarations(style);
  const get = (...props: string[]) => decls.find(([p]) => props.includes(p))?.[1] ?? '';
  const bg = get('background', 'background-color').toLowerCase();
  const border = get('border').toLowerCase().match(/^(\d+px) solid (#[0-9a-f]{6})$/);
  const left = get('border-left').toLowerCase().match(/^(\d+px) solid (#[0-9a-f]{6})$/);
  const classes: string[] = [];
  if (border) {
    const fill = HEX.test(bg) ? bg : PAGE;
    const name = `gk-${cls(fill)}-${cls(border[2])}`;
    classes.push(name);
    // The border goes transparent and two gradients show through: the fill
    // inside the border, the border colour under it. If Gmail drops
    // background-clip the fill covers both and the box only loses its outline.
    found.css.set(name, `border-color:transparent !important;` +
      `background-image:${grad(fill)},${grad(border[2])} !important;` +
      `background-origin:border-box !important;background-clip:padding-box,border-box !important;`);
  } else if (HEX.test(bg)) {
    const name = `gp-${cls(bg)}`;
    classes.push(name);
    found.css.set(name, `background-image:${grad(bg)} !important;`);
  }
  if (left) {
    const name = `gl-${cls(left[2])}-${left[1]}`;
    classes.push(name);
    found.css.set(name, `border-left-color:transparent !important;` +
      `background-image:linear-gradient(to right,${left[2]} ${left[1]},transparent ${left[1]}) !important;` +
      `background-origin:border-box !important;`);
  }
  // Secondary text gets its mid-tone colour; main text keeps its colour.
  let out = style;
  const color = get('color').toLowerCase();
  const next = TEXT[color] ?? '';
  if (next) {
    const isLink = tag === 'a' && !HEX.test(bg) && !border;
    out = [
      ...decls.filter(([p]) => p !== 'color' && !(isLink && p === 'text-decoration')).map(([p, v]) => `${p}:${v}`),
      `color:${next}`,
      ...(isLink ? ['text-decoration:underline'] : []),
    ].join(';') + ';';
  }
  return { style: out, classes, color };
}

function addClasses(attrs: string, classes: string[]): string {
  if (!classes.length) return attrs;
  const m = attrs.match(/\sclass="([^"]*)"/);
  if (m) return attrs.replace(m[0], ` class="${m[1]} ${classes.join(' ')}"`);
  return ` class="${classes.join(' ')}"${attrs}`;
}

export function gmailDarkMode(html: string): string {
  const bodyAt = html.search(/<body\b/i);
  const headEnd = html.indexOf('</head>');
  if (bodyAt === -1 || headEnd === -1 || html.includes('<style>u + .body')) return html;
  const found: Found = { css: new Map() };
  // The open elements with the text colour each one gives its text (its own,
  // or the one it inherits), as the template wrote it.
  const open: { tag: string; color: string }[] = [];
  const inherited = () => (open.length ? open[open.length - 1].color : '');
  const body = html.slice(bodyAt).replace(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g, (token) => {
    if (token.startsWith('<!--')) return token;
    if (token.startsWith('</')) {
      const name = token.slice(2, -1).trim().toLowerCase();
      const at = open.map((o) => o.tag).lastIndexOf(name);
      if (at !== -1) open.length = at;
      return token;
    }
    if (!token.startsWith('<')) return MAIN_TEXT.has(inherited()) ? blendText(token) : token;
    const m = token.match(/^<([a-zA-Z0-9]+)([\s\S]*?)(\/?)>$/);
    if (!m) return token;
    const tag = m[1].toLowerCase();
    let attrs = m[2];
    const classes: string[] = [];
    if (tag === 'body') classes.push('body');
    let color = inherited();
    const style = attrs.match(/\sstyle="([^"]*)"/);
    if (style) {
      const pinned = pinTag(tag, style[1], found);
      classes.push(...pinned.classes);
      if (pinned.color) color = pinned.color;
      if (pinned.style !== style[1]) attrs = attrs.replace(style[0], ` style="${pinned.style}"`);
    }
    if (!VOID.has(tag) && !m[3]) open.push({ tag, color });
    return `<${m[1]}${addClasses(attrs, classes)}${m[3]}>`;
  });
  const rules = [
    'u + .body{}', // marks the email as treated, so a second pass does nothing
    'u + .body .gbs{background:#000;mix-blend-mode:screen;}',
    'u + .body .gbd{background:#000;mix-blend-mode:difference;}',
    // The body itself is the ".body" element, so its own pin has no space.
    ...[...found.css].map(([name, css]) => `u + .body .${name},u + .body.${name}{${css}}`),
  ];
  return `${html.slice(0, headEnd)}<style>${rules.join('')}</style>${html.slice(headEnd, bodyAt)}${body}`;
}
