// Gmail on iPhone, dark mode: candidate C, "light first, dark where asked".
//
// The problem. The Gmail iPhone app in dark mode changes the lightness of
// every text colour, background colour and border colour, so our dark email
// comes out white.
//
// This version stops fighting that. Every outgoing email (called from
// withFooter in email.ts) is turned into a LIGHT email, so:
//   - in Gmail on a phone in dark mode, Gmail's own change makes it dark;
//   - in a mail app that tells the email which theme is on (Apple Mail), the
//     rules under "@media (prefers-color-scheme: dark)" put back the DoorMan
//     dark colours exactly;
//   - in light mode, and in Gmail on the web (which has no dark mode for
//     email), people get a light DoorMan email. That is a change of look.
//
// How: each dark colour in an inline style is swapped for its light partner
// and the element gets a class named after the dark colour; the dark rules use
// those classes. Two things are pinned for Gmail only ("u + .body" matches
// only inside Gmail) with a gradient, which Gmail does not change: the white
// surround of the ticket QR, and the purple of the main button.
//
// No imports: the unit tests and the preview scripts load this file under Node.

// dark colour -> light partner
const BACKGROUNDS: Record<string, string> = {
  '#0a0a12': '#ececf3', // page
  '#15151f': '#ffffff', // card
  '#1f1f2e': '#ffffff', // secondary button
};
const BORDERS: Record<string, string> = { '#2a2a3a': '#d4d4e2' };
const TEXT: Record<string, string> = {
  '#ffffff': '#0a0a12', // titles
  '#e8e8f0': '#1f1f2e', // body text, values
  '#b0b0c8': '#4a4a66', // subtitles
  '#7a7a9a': '#666684', // labels, footnotes
  '#5a5a7a': '#7c7c98', // small print
  '#3a3a4a': '#9a9ab0', // "Powered by"
  '#a78bfa': '#6d28d9', // text links
  '#7c3aed': '#6d28d9',
};
const BUTTON_PURPLE = '#7c3aed';
// In Gmail the button label goes near-black; on this lighter purple it reads.
const BUTTON_PURPLE_GMAIL = '#8b5cf6';

function declarations(style: string): [string, string][] {
  return style.split(';').map((d) => {
    const i = d.indexOf(':');
    return i === -1 ? null : [d.slice(0, i).trim().toLowerCase(), d.slice(i + 1).trim()] as [string, string];
  }).filter((d): d is [string, string] => !!d && d[0] !== '');
}

const cls = (hex: string) => hex.slice(1).toLowerCase();

// One opening tag: the light inline style, the classes, and the rules those
// classes need (`dark` for the dark theme, `gmail` for the Gmail pins).
function lightTag(
  tag: string, style: string, dark: Map<string, string>, gmail: Map<string, string>,
): { style: string; classes: string[] } {
  const decls = declarations(style);
  const bgNow = (decls.find(([p]) => p === 'background' || p === 'background-color')?.[1] ?? '').toLowerCase();
  const classes: string[] = [];
  const out = decls.map(([prop, raw]): [string, string] => {
    const value = raw.toLowerCase();
    if (prop === 'background' || prop === 'background-color') {
      if (BACKGROUNDS[value]) {
        classes.push(`kb-${cls(value)}`);
        dark.set(`kb-${cls(value)}`, `background:${value} !important;`);
        return [prop, BACKGROUNDS[value]];
      }
      if (value === BUTTON_PURPLE) {
        classes.push('gbtn');
        gmail.set('gbtn', `background-image:linear-gradient(${BUTTON_PURPLE_GMAIL},${BUTTON_PURPLE_GMAIL}) !important;`);
      }
      if (value === '#ffffff' && tag === 'img') {
        classes.push('gqr');
        gmail.set('gqr', 'background-image:linear-gradient(#ffffff,#ffffff) !important;');
      }
      return [prop, raw];
    }
    if (prop === 'border') {
      const m = value.match(/^(\d+px solid )(#[0-9a-f]{6})$/);
      if (m && BORDERS[m[2]]) {
        classes.push(`kr-${cls(m[2])}`);
        dark.set(`kr-${cls(m[2])}`, `border-color:${m[2]} !important;`);
        return [prop, m[1] + BORDERS[m[2]]];
      }
      return [prop, raw];
    }
    if (prop === 'color' && TEXT[value] && !(value === '#ffffff' && bgNow === BUTTON_PURPLE)) {
      classes.push(`kc-${cls(value)}`);
      dark.set(`kc-${cls(value)}`, `color:${value} !important;`);
      return [prop, TEXT[value]];
    }
    return [prop, raw];
  });
  return { style: out.map(([p, v]) => `${p}:${v}`).join(';') + ';', classes };
}

function addClasses(attrs: string, classes: string[]): string {
  if (!classes.length) return attrs;
  const m = attrs.match(/\sclass="([^"]*)"/);
  if (m) return attrs.replace(m[0], ` class="${m[1]} ${classes.join(' ')}"`);
  return ` class="${classes.join(' ')}"${attrs}`;
}

const META = '<meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">';

export function gmailDarkMode(html: string): string {
  const bodyAt = html.search(/<body\b/i);
  const headEnd = html.indexOf('</head>');
  if (bodyAt === -1 || headEnd === -1 || html.includes('name="color-scheme"')) return html;
  const dark = new Map<string, string>();
  const gmail = new Map<string, string>();
  const body = html.slice(bodyAt).replace(/<!--[\s\S]*?-->|<[^>]+>/g, (token) => {
    if (token.startsWith('<!--') || token.startsWith('</')) return token;
    const m = token.match(/^<([a-zA-Z0-9]+)([\s\S]*?)(\/?)>$/);
    if (!m) return token;
    const tag = m[1].toLowerCase();
    let attrs = m[2];
    const classes: string[] = tag === 'body' ? ['body'] : [];
    const style = attrs.match(/\sstyle="([^"]*)"/);
    if (style) {
      const light = lightTag(tag, style[1], dark, gmail);
      classes.push(...light.classes);
      attrs = attrs.replace(style[0], ` style="${light.style}"`);
    }
    return `<${m[1]}${addClasses(attrs, classes)}${m[3]}>`;
  });
  const css = ':root{color-scheme:light dark;supported-color-schemes:light dark;}' +
    `@media (prefers-color-scheme: dark){${[...dark].map(([name, rule]) => `.${name}{${rule}}`).join('')}}` +
    [...gmail].map(([name, rule]) => `u + .body .${name}{${rule}}`).join('');
  return `${html.slice(0, headEnd)}${META}<style>${css}</style>${html.slice(headEnd, bodyAt)}${body}`;
}
