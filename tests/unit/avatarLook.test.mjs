// Unit tests for the initials avatar (src/lib/avatarLook.js) and its database
// check (supabase/migrations/20261231150000_profile_avatar_look.sql).
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { COLOURWAYS, STYLES, defaultLook, initialsFor, lookStyle, parseLook, resolveLook } from "../../src/lib/avatarLook.js";

test("two initials: first and last word", () => {
  assert.equal(initialsFor("Alex Morgan"), "AM");
  assert.equal(initialsFor("  alex   de la morgan "), "AM");
  assert.equal(initialsFor("Sam Taylor (2 of 3)"), "ST");
  assert.equal(initialsFor("Zoë Ørsted"), "ZØ");
});

test("one name gives its first two letters", () => {
  assert.equal(initialsFor("Mo"), "MO");
  assert.equal(initialsFor("madonna"), "MA");
  assert.equal(initialsFor("X"), "X");
});

test("an email uses the part before the @", () => {
  assert.equal(initialsFor("sam.taylor@example.com"), "ST");
  assert.equal(initialsFor("jordan@example.com"), "JO");
});

test("no letters gives a question mark", () => {
  assert.equal(initialsFor(""), "?");
  assert.equal(initialsFor(null), "?");
  assert.equal(initialsFor("🎉 !!"), "?");
});

test("the default look is stable and ignores case, spaces and ticket numbers", () => {
  const a = defaultLook("Alex Morgan");
  assert.equal(defaultLook("Alex Morgan"), a);
  assert.equal(defaultLook("  alex   morgan "), a);
  assert.equal(defaultLook("Alex Morgan (1 of 2)"), a);
  assert.ok(parseLook(a));
});

test("default looks spread over every colourway and style", () => {
  const colours = new Set();
  const styles = new Set();
  for (let i = 0; i < 400; i++) {
    const { colourway, style } = parseLook(defaultLook(`Person ${i}`));
    colours.add(colourway.id);
    styles.add(style.id);
  }
  assert.equal(colours.size, COLOURWAYS.length);
  assert.equal(styles.size, STYLES.length);
});

test("a saved look wins; an invalid one falls back to the default", () => {
  assert.equal(resolveLook("sunset:neon", "Alex Morgan").colourway.id, "sunset");
  assert.equal(resolveLook("sunset:neon", "Alex Morgan").style.id, "neon");
  const fallback = parseLook(defaultLook("Alex Morgan"));
  for (const bad of ["", null, undefined, "sunset", "sunset:sparkle", "pink:neon", "sunset:neon:x"]) {
    assert.deepEqual(resolveLook(bad, "Alex Morgan"), fallback, String(bad));
  }
});

test("every look has a background and a text colour", () => {
  for (const c of COLOURWAYS) {
    for (const s of STYLES) {
      const css = lookStyle(parseLook(`${c.id}:${s.id}`));
      assert.ok(css.background && css.color, `${c.id}:${s.id}`);
    }
  }
});

test("the database check allows exactly the looks the app offers", () => {
  const sql = readFileSync(new URL("../../supabase/migrations/20261231150000_profile_avatar_look.sql", import.meta.url), "utf8");
  const m = sql.match(/avatar_look ~ '\^\(([^)]*)\):\(([^)]*)\)\$'/);
  assert.ok(m, "check constraint found");
  assert.deepEqual(m[1].split("|").sort(), COLOURWAYS.map((c) => c.id).sort());
  assert.deepEqual(m[2].split("|").sort(), STYLES.map((s) => s.id).sort());
});
