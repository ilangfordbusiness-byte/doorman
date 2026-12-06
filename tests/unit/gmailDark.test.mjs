// Unit tests for the Gmail iPhone dark mode treatment
// (supabase/functions/_shared/gmailDark.ts) and the auth templates that carry it.
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gmailDarkMode } from "../../supabase/functions/_shared/gmailDark.ts";

const page = (inner) => `<!DOCTYPE html><html><head><meta charset="utf-8"></head>` +
  `<body style="margin:0;background:#0a0a12;">${inner}</body></html>`;

// HSL lightness of "#rrggbb", 0 to 1.
const lightness = (hex) => {
  const [r, g, b] = hex.slice(1).match(/../g).map((h) => parseInt(h, 16) / 255);
  return (Math.max(r, g, b) + Math.min(r, g, b)) / 2;
};

test("light text becomes a colour of middle lightness, which Gmail's change keeps", () => {
  const out = gmailDarkMode(page(
    `<h1 style="color:#ffffff;">T</h1><p style="color:#e8e8f0;">a</p><p style="color:#b0b0c8;">b</p>` +
    `<p style="color:#7a7a9a;">c</p><p style="color:#5a5a7a;">d</p><p style="color:#3a3a4a;">e</p>`));
  const colours = [...out.matchAll(/color:(#[0-9a-f]{6})/g)].map((m) => m[1]);
  assert.equal(colours.length, 6);
  for (const c of colours) assert.ok(Math.abs(lightness(c) - 0.5) <= 0.06, `${c} ${lightness(c)}`);
});

test("a purple button keeps its white label; a dark button's label goes mid grey", () => {
  const out = gmailDarkMode(page(
    `<a href="#" style="background:#7c3aed;color:#ffffff;">Go</a>` +
    `<a href="#" style="color:#ffffff;background:#1f1f2e;border:1px solid #2a2a3a;">More</a>`));
  assert.ok(out.includes(`<a class="gp-7c3aed" href="#" style="background:#7c3aed;color:#ffffff;">`));
  assert.match(out, /<a class="gk-1f1f2e-2a2a3a" href="#" style="[^"]*color:#7c7c90;">/);
});

test("a purple text link becomes an underlined mid violet-grey link", () => {
  const out = gmailDarkMode(page(`<a href="#" style="color:#a78bfa;font-weight:600;text-decoration:none;">View</a>`));
  assert.ok(out.includes(`style="font-weight:600;color:#7a6aa6;text-decoration:underline;"`));
});

test("backgrounds are pinned by Gmail-only rules; pictures and text are not wrapped", () => {
  const out = gmailDarkMode(page(
    `<div style="background:#15151f;border:1px solid #2a2a3a;"><img src="https://x/qr.png" alt="QR ticket 1" style="background:#ffffff;padding:8px;" /><p>📅 Show this code</p></div>`));
  const css = out.match(/<style>([\s\S]*?)<\/style>/)[1];
  for (const rule of css.split("}").filter(Boolean)) assert.ok(rule.startsWith("u + .body"), rule);
  assert.ok(!css.includes("mix-blend-mode"));
  assert.ok(css.includes("linear-gradient(#ffffff,#ffffff)"));
  assert.ok(out.includes('<body class="body gp-0a0a12"'));
  assert.ok(out.includes("<p>📅 Show this code</p>"));
  assert.ok(!out.includes("<span"));
});

test("running it twice changes nothing more; a fragment with no head is left alone", () => {
  const once = gmailDarkMode(page(`<p style="color:#ffffff;">Hello</p>`));
  assert.equal(gmailDarkMode(once), once);
  assert.equal(gmailDarkMode(`<p>Hello</p>`), `<p>Hello</p>`);
});

test("a style that only had a colour does not start with a stray semicolon", () => {
  const out = gmailDarkMode(page(`<a href="#" style="color:#3a3a4a;">x</a>`));
  assert.ok(out.includes(`<a href="#" style="color:#6e6e82;text-decoration:underline;">`));
});

// The auth emails are sent by Supabase Auth as stored, so the treatment is in
// the files (scripts/treat-auth-templates.mjs).
for (const name of ["confirmation", "recovery", "email_change"]) {
  test(`auth template ${name} carries the treatment and no color-scheme tag`, () => {
    const html = readFileSync(new URL(`../../supabase/templates/${name}.html`, import.meta.url), "utf8");
    assert.equal(gmailDarkMode(html), html, "run scripts/treat-auth-templates.mjs");
    assert.ok(html.includes('<body class="body gp-0a0a12"'));
    assert.ok(html.includes("u + .body .gp-0a0a12,u + .body.gp-0a0a12{background-image:linear-gradient(#0a0a12,#0a0a12) !important;}"));
    assert.ok(!html.includes("color-scheme"));
    // No light text colour is left, apart from the white label of the purple button.
    const light = [...html.matchAll(/<[^>]*style="([^"]*)"/g)].map((m) => m[1])
      .filter((style) => /(^|;)color:#(ffffff|e8e8f0|b0b0c8|7a7a9a|3a3a4a)/.test(style) && !style.includes("background:#7c3aed"));
    assert.deepEqual(light, []);
    assert.match(html, /\{\{ \.TokenHash \}\}/);
  });
}
