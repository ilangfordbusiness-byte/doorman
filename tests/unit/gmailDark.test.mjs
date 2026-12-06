// Unit tests for the Gmail iPhone dark mode treatment, candidate A
// (supabase/functions/_shared/gmailDark.ts).
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { gmailDarkMode } from "../../supabase/functions/_shared/gmailDark.ts";

const page = (inner) => `<!DOCTYPE html><html><head><meta charset="utf-8"></head>` +
  `<body style="margin:0;background:#0a0a12;">${inner}</body></html>`;
const SPANS = /<span class="gbs"><span class="gbd">([\s\S]*?)<\/span><\/span>/g;

test("text goes in the two blend spans; an emoji stays outside them", () => {
  const out = gmailDarkMode(page(`<p style="color:#ffffff;">📅 Date: Saturday 🙌🏽 see you</p>`));
  const blended = [...out.matchAll(SPANS)].map((m) => m[1]);
  assert.deepEqual(blended, ["Date: Saturday", "see you"]);
  assert.ok(out.includes("📅 <span"));
  assert.ok(out.includes("</span></span> 🙌🏽 <span"));
});

test("a picture is never inside a blend span, and the QR's white surround is pinned", () => {
  const out = gmailDarkMode(page(
    `<div style="background:#15151f;border:1px solid #2a2a3a;"><img src="https://x/qr.png" alt="QR ticket 1" style="background:#ffffff;padding:8px;" /><p>Show this code</p></div>`));
  assert.match(out, /<img class="gp-ffffff" src="https:\/\/x\/qr\.png" alt="QR ticket 1"[^>]*\/>/);
  assert.ok(!/gbd">[^<]*<img/.test(out));
  assert.ok(out.includes("u + .body .gp-ffffff,u + .body.gp-ffffff{background-image:linear-gradient(#ffffff,#ffffff) !important;}"));
  assert.ok(out.includes('class="gk-15151f-2a2a3a"'));
});

test("every rule is for Gmail only, and the body gets the class the rules need", () => {
  const out = gmailDarkMode(page(`<a href="#" style="background:#7c3aed;color:#ffffff;">Go</a>`));
  const css = out.match(/<style>([\s\S]*?)<\/style>/)[1];
  for (const rule of css.split("}").filter(Boolean)) assert.ok(rule.startsWith("u + .body"), rule);
  assert.ok(out.includes('<body class="body gp-0a0a12"'));
  assert.ok(out.includes('<a class="gp-7c3aed" href="#" style="background:#7c3aed;color:#ffffff;">'));
});

test("inline styles are not changed, apart from purple text links", () => {
  const inner = `<p style="margin:0;color:#7a7a9a;">Label</p>`;
  assert.ok(gmailDarkMode(page(inner)).includes(`<p style="margin:0;color:#7a7a9a;">`));
  const link = gmailDarkMode(page(`<a href="#" style="color:#a78bfa;font-weight:600;text-decoration:none;">View</a>`));
  assert.ok(link.includes(`style="font-weight:600;color:#ffffff;text-decoration:underline;"`));
});

test("running it twice changes nothing more; a fragment with no head is left alone", () => {
  const once = gmailDarkMode(page(`<p>Hello</p>`));
  assert.equal(gmailDarkMode(once), once);
  assert.equal(gmailDarkMode(`<p>Hello</p>`), `<p>Hello</p>`);
});

test("links, entities and comments survive", () => {
  const out = gmailDarkMode(page(`<!-- note --><p>Tom &amp; Jo <a href="https://x/?a=1&amp;b=2" style="color:#7a7a9a;">here</a></p>`));
  assert.ok(out.includes("<!-- note -->"));
  assert.ok(out.includes('href="https://x/?a=1&amp;b=2"'));
  assert.deepEqual([...out.matchAll(SPANS)].map((m) => m[1]), ["Tom &amp; Jo", "here"]);
});
