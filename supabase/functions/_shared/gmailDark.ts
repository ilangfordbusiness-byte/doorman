// Gmail on iPhone, dark mode: pinned backgrounds and mid-tone text.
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
//      These rules start with "u + .body", which matches only inside Gmail.
//   2. Text. Nothing stops Gmail from changing a text colour, so the text
//      colours are changed, for every mail app, to ones Gmail cannot spoil:
//      a colour of middle lightness stays about the same when its lightness
//      is turned over. White and light grey text become one mid grey, labels
//      a mid violet-grey. The email is duller everywhere; that is the cost.
//      A purple button keeps its white label (Gmail makes it near-black, and
//      both read on purple).
//   3. No blend modes. Pictures and emoji are not touched. The ticket QR's
//      white surround is pinned white, so the code keeps its quiet zone.
//
// A white title is not possible this way: Gmail turns white into near-black.
// Checked on a real iPhone (Gmail app, dark mode) by the owner.
//
// If Gmail drops the <style> block (it does for a non-Google account in the
// Gmail app), the backgrounds turn white as before and the mid grey text
// still reads on white.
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
const MID = '#7c7c90';        // titles, values, body text (was white / #e8e8f0 / #b0b0c8)
const MID_LABEL = '#7a6aa6';  // labels, kickers, footnotes, text links (was #7a7a9a and the purples)
const MID_FAINT = '#6e6e82';  // small print (was #5a5a7a and #3a3a4a, which Gmail would make bright)
const TEXT: Record<string, string> = {
  '#ffffff': MID, '#e8e8f0': MID, '#b0b0c8': MID,
  '#7a7a9a': MID_LABEL, '#7c3aed': MID_LABEL, '#a78bfa': MID_LABEL,
  '#5a5a7a': MID_FAINT, '#3a3a4a': MID_FAINT,
};
const BUTTON_PURPLE = '#7c3aed';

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
// rules to `found.css`. Returns the new style and the classes.
function pinTag(tag: string, style: string, found: Found): { style: string; classes: string[] } {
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
  // Text colour. A white label on a purple button stays white.
  let out = style;
  const color = get('color').toLowerCase();
  const next = bg === BUTTON_PURPLE && color === '#ffffff' ? '' : TEXT[color] ?? '';
  if (next) {
    const isLink = tag === 'a' && !HEX.test(bg) && !border;
    out = [
      ...decls.filter(([p]) => p !== 'color' && !(isLink && p === 'text-decoration')).map(([p, v]) => `${p}:${v}`),
      `color:${next}`,
      ...(isLink ? ['text-decoration:underline'] : []),
    ].join(';') + ';';
  }
  return { style: out, classes };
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
  const body = html.slice(bodyAt).replace(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g, (token) => {
    if (token.startsWith('<!--') || token.startsWith('</')) return token;
    if (!token.startsWith('<')) return token;
    const m = token.match(/^<([a-zA-Z0-9]+)([\s\S]*?)(\/?)>$/);
    if (!m) return token;
    const tag = m[1].toLowerCase();
    let attrs = m[2];
    const classes: string[] = [];
    if (tag === 'body') classes.push('body');
    const style = attrs.match(/\sstyle="([^"]*)"/);
    if (style) {
      const pinned = pinTag(tag, style[1], found);
      classes.push(...pinned.classes);
      if (pinned.style !== style[1]) attrs = attrs.replace(style[0], ` style="${pinned.style}"`);
    }
    return `<${m[1]}${addClasses(attrs, classes)}${m[3]}>`;
  });
  const rules = [
    'u + .body{}', // marks the email as treated, so a second pass does nothing
    // The body itself is the ".body" element, so its own pin has no space.
    ...[...found.css].map(([name, css]) => `u + .body .${name},u + .body.${name}{${css}}`),
  ];
  return `${html.slice(0, headEnd)}<style>${rules.join('')}</style>${html.slice(headEnd, bodyAt)}${body}`;
}
