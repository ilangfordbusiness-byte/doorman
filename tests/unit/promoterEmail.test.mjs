// Unit tests for the promoter email rule (src/lib/promoterEmail.js): the email
// is optional with a commission of 0 and required above 0.
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { EMAIL_NEEDED, isEmailNeededError, promoterEmailError } from "../../src/lib/promoterEmail.js";

test("no email is fine with a commission of 0", () => {
  for (const zero of [0, "0", "0.00", "0.0"]) {
    assert.equal(promoterEmailError("", zero), null, String(zero));
    assert.equal(promoterEmailError("   ", zero), null, String(zero));
    assert.equal(promoterEmailError(null, zero), null, String(zero));
    assert.equal(promoterEmailError(undefined, zero), null, String(zero));
  }
});

test("no email is refused with a commission above 0", () => {
  for (const paid of [10, "10", "0.5", "2.00", 0.01]) {
    const problem = promoterEmailError("", paid);
    assert.equal(problem?.title, "Promoter email required", String(paid));
    assert.equal(problem?.inline, EMAIL_NEEDED, String(paid));
  }
  assert.equal(EMAIL_NEEDED, "Add this promoter's email before setting a commission.");
});

test("a typed email is always format-checked, whatever the commission", () => {
  for (const commission of [0, "0", 10, "10"]) {
    assert.equal(promoterEmailError("reframe@example.com", commission), null);
    for (const bad of ["reframe", "reframe@", "@example.com", "re frame@example.com", "reframe@example"]) {
      assert.equal(promoterEmailError(bad, commission)?.title, "Check the promoter's email", `${bad} / ${commission}`);
    }
  }
});

test("the database's refusal is recognised", () => {
  assert.equal(isEmailNeededError(new Error("Add this promoter's email before setting a commission.")), true);
  assert.equal(isEmailNeededError(new Error('violates "promoters_email_for_commission"')), true);
  assert.equal(isEmailNeededError(new Error("network down")), false);
  assert.equal(isEmailNeededError(null), false);
});
