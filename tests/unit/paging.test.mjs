// Unit tests for the paging helpers (supabase/functions/_shared/paging.ts):
// selectAll reads past PostgREST's 1000-row cap, chunk splits `.in(...)` lists.
// Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { chunk, selectAll } from "../../supabase/functions/_shared/paging.ts";

// A fake table of `total` rows that, like PostgREST, never returns more than
// `cap` rows for one request and gives no error for the rest.
function fakeTable(total, cap = 1000) {
  const rows = Array.from({ length: total }, (_, i) => ({ id: i }));
  const calls = [];
  const page = (from, to) => {
    calls.push([from, to]);
    return Promise.resolve({ data: rows.slice(from, Math.min(to + 1, from + cap)), error: null });
  };
  return { page, calls };
}

test("one unpaged read stops at 1000 rows; selectAll returns all 1344", async () => {
  const { page, calls } = fakeTable(1344);
  const firstRequestOnly = (await page(0, 999_999)).data;
  assert.equal(firstRequestOnly.length, 1000);
  calls.length = 0;

  const all = await selectAll(page);
  assert.equal(all.length, 1344);
  assert.deepEqual(calls, [[0, 999], [1000, 1999]]);
  assert.deepEqual(all.map((r) => r.id), Array.from({ length: 1344 }, (_, i) => i));
});

test("selectAll asks for one more page when the last page is exactly full", async () => {
  const { page, calls } = fakeTable(2000);
  assert.equal((await selectAll(page)).length, 2000);
  assert.deepEqual(calls, [[0, 999], [1000, 1999], [2000, 2999]]);
});

test("selectAll handles an empty table and a null page", async () => {
  assert.deepEqual(await selectAll(fakeTable(0).page), []);
  assert.deepEqual(await selectAll(() => Promise.resolve({ data: null, error: null })), []);
});

test("selectAll throws when a page fails, so a caller never uses part of a list", async () => {
  const { page } = fakeTable(1500);
  const failing = (from, to) => from === 0 ? page(from, to) : Promise.resolve({ data: null, error: { message: "boom" } });
  await assert.rejects(selectAll(failing), /selectAll: boom/);
});

test("selectAll honours a smaller page size", async () => {
  const { page, calls } = fakeTable(5);
  assert.equal((await selectAll(page, 2)).length, 5);
  assert.deepEqual(calls, [[0, 1], [2, 3], [4, 5]]);
});

test("chunk splits a list and keeps every item in order", () => {
  assert.deepEqual(chunk([], 3), []);
  assert.deepEqual(chunk([1, 2, 3], 3), [[1, 2, 3]]);
  assert.deepEqual(chunk([1, 2, 3, 4, 5, 6, 7], 3), [[1, 2, 3], [4, 5, 6], [7]]);
  const big = Array.from({ length: 1344 }, (_, i) => i);
  const parts = chunk(big, 100);
  assert.equal(parts.length, 14);
  assert.deepEqual(parts.flat(), big);
});
