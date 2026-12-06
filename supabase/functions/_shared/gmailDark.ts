// Gmail on iPhone, dark mode: candidate A, "blend layers".
//
// The problem. The Gmail iPhone app in dark mode changes the lightness of
// every text colour, background colour and border colour, so our dark email
// comes out white. It does not change background images (a gradient is one).
//
// What this does to every outgoing email (called from withFooter in email.ts):
//   1. Backgrounds. Each element with a background colour gets a class, and a
//      rule repeats that colour as a gradient, which Gmail leaves alone.
//      A border is drawn by a second gradient under a transparent border.
//   2. Text. Gmail still turns light text dark. Each piece of text sits in two
//      spans, "screen" outside and "difference" inside (Rémi Parmentier's
//      method): the difference layer turns Gmail's dark text light again and
//      the screen layer lets the background show through.
//   3. Emoji and pictures stay outside the spans, because a difference layer
//      would turn their colours inside out. The ticket QR is a picture, so it
//      is never touched; its white surround is pinned white.
//
// Every rule starts with "u + .body", which matches only inside Gmail. Any
// other mail app sees the same email as before plus spans and classes that do
// nothing. If Gmail drops the <style> block (it does for a non-Google account
// in the Gmail app), nothing here applies and the email looks as it did
// before this change.
//
// No imports: the unit tests and the preview scripts load this file under Node.

const HEX = /^#[0-9a-fA-F]{6}$/;
const PAGE = '#0a0a12'; // the fill behind an element that has a border but no background

// Purple text links come out olive after the two layers (the hue turns half
// a circle), so in this version they are white and underlined everywhere.
const LINK_PURPLES = new Set(['#7c3aed', '#a78bfa']);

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
  let out = style;
  if (tag === 'a' && !HEX.test(bg) && LINK_PURPLES.has(get('color').toLowerCase())) {
    out = decls.filter(([p]) => p !== 'color' && p !== 'text-decoration')
      .map(([p, v]) => `${p}:${v}`).join(';') + ';color:#ffffff;text-decoration:underline;';
  }
  return { style: out, classes };
}

function addClasses(attrs: string, classes: string[]): string {
  if (!classes.length) return attrs;
  const m = attrs.match(/\sclass="([^"]*)"/);
  if (m) return attrs.replace(m[0], ` class="${m[1]} ${classes.join(' ')}"`);
  return ` class="${classes.join(' ')}"${attrs}`;
}

// An emoji with its modifiers and joined parts ("🗺️", "🙌🏽", "👨‍👩‍👧").
const EMOJI = /(\p{Extended_Pictographic}(?:️|\p{Emoji_Modifier}|‍\p{Extended_Pictographic})*)/u;
const OPEN = '<span class="gbs"><span class="gbd">';
const CLOSE = '</span></span>';

// Text in the two blend spans, emoji and the white space around the text
// left outside.
function blendText(text: string): string {
  return text.split(EMOJI).map((part, i) => {
    if (i % 2 === 1 || !/\S/.test(part)) return part; // an emoji, or only white space
    const [, lead, core, trail] = part.match(/^(\s*)([\s\S]*?)(\s*)$/) as RegExpMatchArray;
    return `${lead}${OPEN}${core}${CLOSE}${trail}`;
  }).join('');
}

export function gmailDarkMode(html: string): string {
  const bodyAt = html.search(/<body\b/i);
  const headEnd = html.indexOf('</head>');
  if (bodyAt === -1 || headEnd === -1 || html.includes('class="gbs"')) return html;
  const found: Found = { css: new Map() };
  let seenBody = false;
  const body = html.slice(bodyAt).replace(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g, (token) => {
    if (token.startsWith('<!--') || token.startsWith('</')) return token;
    if (!token.startsWith('<')) return seenBody ? blendText(token) : token;
    const m = token.match(/^<([a-zA-Z0-9]+)([\s\S]*?)(\/?)>$/);
    if (!m) return token;
    const tag = m[1].toLowerCase();
    let attrs = m[2];
    const classes: string[] = [];
    if (tag === 'body') { seenBody = true; classes.push('body'); }
    const style = attrs.match(/\sstyle="([^"]*)"/);
    if (style) {
      const pinned = pinTag(tag, style[1], found);
      classes.push(...pinned.classes);
      if (pinned.style !== style[1]) attrs = attrs.replace(style[0], ` style="${pinned.style}"`);
    }
    return `<${m[1]}${addClasses(attrs, classes)}${m[3]}>`;
  });
  const rules = [
    'u + .body .gbs{background:#000;mix-blend-mode:screen;}',
    'u + .body .gbd{background:#000;mix-blend-mode:difference;}',
    // The body itself is the ".body" element, so its own pin has no space.
    ...[...found.css].map(([name, css]) => `u + .body .${name},u + .body.${name}{${css}}`),
  ];
  return `${html.slice(0, headEnd)}<style>${rules.join('')}</style>${html.slice(headEnd, bodyAt)}${body}`;
}
