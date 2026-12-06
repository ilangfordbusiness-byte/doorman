// Unit tests for the Gmail iPhone dark mode treatment
// (supabase/functions/_shared/gmailDark.ts) and the auth templates that carry it.
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gmailDarkMode } from "../../supabase/functions/_shared/gmailDark.ts";

const page = (inner) => `<!DOCTYPE html><html><head><meta charset="utf-8"></head>` +
  `<body style="margin:0;background:#0a0a12;">${inner}</body></html>`;
const SPANS = /<span class="gbs"><span class="gbd">([\s\S]*?)<\/span><\/span>/g;
const blended = (html) => [...html.matchAll(SPANS)].map((m) => m[1]);

// HSL lightness of "#rrggbb", 0 to 1.
const lightness = (hex) => {
  const [r, g, b] = hex.slice(1).match(/../g).map((h) => parseInt(h, 16) / 255);
  return (Math.max(r, g, b) + Math.min(r, g, b)) / 2;
};

test("main text keeps its white colour and goes in the two blend spans", () => {
  const out = gmailDarkMode(page(
    `<h1 style="margin:0;color:#ffffff;">Title</h1><p style="color:#e8e8f0;">Body copy</p>`));
  assert.ok(out.includes(`<h1 style="margin:0;color:#ffffff;"><span class="gbs"><span class="gbd">Title</span></span></h1>`));
  assert.ok(out.includes(`<p style="color:#e8e8f0;"><span class="gbs"><span class="gbd">Body copy</span></span></p>`));
});

test("secondary text is not blended; it becomes a colour of middle lightness", () => {
  const out = gmailDarkMode(page(
    `<p style="color:#b0b0c8;">a</p><p style="color:#7a7a9a;">b</p><p style="color:#5a5a7a;">c</p><p style="color:#3a3a4a;">d</p>`));
  assert.deepEqual(blended(out), []);
  const colours = [...out.matchAll(/color:(#[0-9a-f]{6})/g)].map((m) => m[1]);
  assert.equal(colours.length, 4);
  for (const c of colours) assert.ok(Math.abs(lightness(c) - 0.5) <= 0.06, `${c} ${lightness(c)}`);
});

test("text takes the colour of the nearest element that sets one", () => {
  const out = gmailDarkMode(page(
    `<div style="font-size:14px;color:#e8e8f0;"><div><span style="color:#7a7a9a;">📅 Date:</span> Saturday</div>` +
    `<p style="margin:0;">Inherits <strong>near-white</strong></p></div>` +
    `<p style="color:#7a7a9a;">Footnote with <strong>bold</strong> and <a href="#" style="color:#ffffff;">a white link</a></p><p>No colour</p>`));
  assert.deepEqual(blended(out), ["Saturday", "Inherits", "near-white", "a white link"]);
  assert.ok(out.includes(`<span style="color:#7a6aa6;">📅 Date:</span>`));
});

test("an emoji in main text stays outside the spans", () => {
  const out = gmailDarkMode(page(`<h1 style="color:#ffffff;">🎉 Launch night 🙌🏽 tonight</h1>`));
  assert.deepEqual(blended(out), ["Launch night", "tonight"]);
  assert.ok(out.includes("🎉 <span"));
  assert.ok(out.includes("</span></span> 🙌🏽 <span"));
});

test("button labels are white through the spans; the button background is only pinned", () => {
  const out = gmailDarkMode(page(
    `<a href="#" style="background:#7c3aed;color:#ffffff;">Go</a>` +
    `<a href="#" style="color:#ffffff;background:#1f1f2e;border:1px solid #2a2a3a;">More</a>`));
  assert.ok(out.includes(`<a class="gp-7c3aed" href="#" style="background:#7c3aed;color:#ffffff;"><span class="gbs"><span class="gbd">Go</span></span></a>`));
  assert.ok(out.includes(`<a class="gk-1f1f2e-2a2a3a" href="#" style="color:#ffffff;background:#1f1f2e;border:1px solid #2a2a3a;"><span class="gbs"><span class="gbd">More</span></span></a>`));
});

test("a purple text link becomes an underlined mid violet-grey link, not blended", () => {
  const out = gmailDarkMode(page(`<a href="#" style="color:#a78bfa;font-weight:600;text-decoration:none;">View</a>`));
  assert.ok(out.includes(`style="font-weight:600;color:#7a6aa6;text-decoration:underline;">View</a>`));
});

test("a picture is never inside a span, and the QR's white surround is pinned", () => {
  const out = gmailDarkMode(page(
    `<div style="background:#15151f;border:1px solid #2a2a3a;color:#e8e8f0;"><img src="https://x/qr.png" alt="QR ticket 1" style="background:#ffffff;padding:8px;" /><p>Show this code</p></div>`));
  assert.match(out, /<img class="gp-ffffff" src="https:\/\/x\/qr\.png" alt="QR ticket 1"[^>]*\/>/);
  assert.ok(!/<span class="gbd">[^<]*<img/.test(out));
  assert.deepEqual(blended(out), ["Show this code"]);
  assert.ok(out.includes("linear-gradient(#ffffff,#ffffff)"));
  assert.ok(out.includes('class="gk-15151f-2a2a3a"'));
});

test("every rule is for Gmail only, and the spans carry no box styles", () => {
  const out = gmailDarkMode(page(`<h1 style="color:#ffffff;">T</h1><a href="#" style="background:#7c3aed;color:#ffffff;">Go</a>`));
  const css = out.match(/<style>([\s\S]*?)<\/style>/)[1];
  for (const rule of css.split("}").filter(Boolean)) assert.ok(rule.startsWith("u + .body"), rule);
  assert.ok(css.includes("u + .body .gbs{background:#000;mix-blend-mode:screen;}"));
  assert.ok(css.includes("u + .body .gbd{background:#000;mix-blend-mode:difference;}"));
  assert.ok(!/\.gb[sd]\{[^}]*(padding|margin|display|line-height)/.test(css));
  assert.ok(out.includes('<body class="body gp-0a0a12"'));
  assert.ok(!out.includes("color-scheme"));
});

test("a style that only had a colour does not start with a stray semicolon", () => {
  const out = gmailDarkMode(page(`<a href="#" style="color:#3a3a4a;">x</a>`));
  assert.ok(out.includes(`<a href="#" style="color:#6e6e82;text-decoration:underline;">`));
});

test("running it twice changes nothing more; a fragment with no head is left alone", () => {
  const once = gmailDarkMode(page(`<p style="color:#ffffff;">Hello</p>`));
  assert.equal(gmailDarkMode(once), once);
  assert.equal(gmailDarkMode(`<p>Hello</p>`), `<p>Hello</p>`);
});

test("links, entities and comments survive", () => {
  const out = gmailDarkMode(page(`<!-- note --><p style="color:#e8e8f0;">Tom &amp; Jo <a href="https://x/?a=1&amp;b=2" style="color:#7a7a9a;">here</a></p>`));
  assert.ok(out.includes("<!-- note -->"));
  assert.ok(out.includes('href="https://x/?a=1&amp;b=2"'));
  assert.deepEqual(blended(out), ["Tom &amp; Jo"]);
});

// The auth emails are sent by Supabase Auth as stored, so the treatment is in
// the files (scripts/treat-auth-templates.mjs).
for (const name of ["confirmation", "recovery", "email_change"]) {
  test(`auth template ${name} carries the treatment and no color-scheme tag`, () => {
    const html = readFileSync(new URL(`../../supabase/templates/${name}.html`, import.meta.url), "utf8");
    assert.equal(gmailDarkMode(html), html, "run scripts/treat-auth-templates.mjs");
    assert.ok(html.includes('<body class="body gp-0a0a12"'));
    assert.ok(html.includes("u + .body .gp-0a0a12,u + .body.gp-0a0a12{background-image:linear-gradient(#0a0a12,#0a0a12) !important;}"));
    assert.ok(html.includes("u + .body .gbd{background:#000;mix-blend-mode:difference;}"));
    assert.ok(!html.includes("color-scheme"));
    // The title is white and blended; no old secondary colour is left.
    assert.match(html, /<h1 style="[^"]*color:#ffffff;[^"]*"><span class="gbs"><span class="gbd">[^<]+<\/span><\/span><\/h1>/);
    assert.ok(!/color:#(b0b0c8|7a7a9a|5a5a7a|3a3a4a)/.test(html));
    // No template variable inside a span pair is split or lost.
    assert.match(html, /\{\{ \.TokenHash \}\}/);
  });
}
