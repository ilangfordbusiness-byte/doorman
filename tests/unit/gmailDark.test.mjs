// Unit tests for the Gmail iPhone dark mode treatment, candidate C
// (supabase/functions/_shared/gmailDark.ts).
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { gmailDarkMode } from "../../supabase/functions/_shared/gmailDark.ts";

const page = (inner) => `<!DOCTYPE html><html><head><meta charset="utf-8"></head>` +
  `<body style="margin:0;background:#0a0a12;">${inner}</body></html>`;

test("dark inline colours become light ones, with a class named after the dark colour", () => {
  const out = gmailDarkMode(page(
    `<div style="background:#15151f;border:1px solid #2a2a3a;padding:20px;"><h1 style="color:#ffffff;">T</h1></div>`));
  assert.ok(out.includes('<body class="body kb-0a0a12" style="margin:0;background:#ececf3;">'));
  assert.ok(out.includes('<div class="kb-15151f kr-2a2a3a" style="background:#ffffff;border:1px solid #d4d4e2;padding:20px;">'));
  assert.ok(out.includes('<h1 class="kc-ffffff" style="color:#0a0a12;">'));
});

test("the dark theme rules put every original colour back", () => {
  const out = gmailDarkMode(page(
    `<div style="background:#15151f;border:1px solid #2a2a3a;"><p style="color:#e8e8f0;">x</p></div>`));
  const dark = out.match(/@media \(prefers-color-scheme: dark\)\{([\s\S]*?\})\}/)[1];
  for (const rule of [
    ".kb-0a0a12{background:#0a0a12 !important;}", ".kb-15151f{background:#15151f !important;}",
    ".kr-2a2a3a{border-color:#2a2a3a !important;}", ".kc-e8e8f0{color:#e8e8f0 !important;}",
  ]) assert.ok(dark.includes(rule), rule);
  assert.ok(out.includes('<meta name="color-scheme" content="light dark">'));
});

test("a purple button keeps its colours and gets a Gmail-only pin", () => {
  const out = gmailDarkMode(page(`<a href="#" style="background:#7c3aed;color:#ffffff;">Go</a>`));
  assert.ok(out.includes('<a class="gbtn" href="#" style="background:#7c3aed;color:#ffffff;">'));
  assert.ok(out.includes("u + .body .gbtn{background-image:linear-gradient(#8b5cf6,#8b5cf6) !important;}"));
});

test("the QR picture keeps its white surround, pinned for Gmail; a white card is not pinned", () => {
  const out = gmailDarkMode(page(
    `<div style="background:#15151f;"><img src="https://x/qr.png" alt="QR ticket 1" style="background:#ffffff;padding:8px;" /></div>`));
  assert.match(out, /<img class="gqr" src="https:\/\/x\/qr\.png" alt="QR ticket 1" style="background:#ffffff;padding:8px;" \/>/);
  assert.ok(out.includes("u + .body .gqr{background-image:linear-gradient(#ffffff,#ffffff) !important;}"));
  assert.ok(!out.includes('<div class="kb-15151f gqr"'));
});

test("running it twice changes nothing more; a fragment with no head is left alone", () => {
  const once = gmailDarkMode(page(`<p style="color:#ffffff;">Hello</p>`));
  assert.equal(gmailDarkMode(once), once);
  assert.equal(gmailDarkMode(`<p>Hello</p>`), `<p>Hello</p>`);
});
