// Paging helpers with no imports, so the unit tests can load them under Node
// (tests/unit/paging.test.mjs). Edge functions import them from db.ts.

// PostgREST returns at most max_rows (1000) rows for one request and gives no
// error for the rows it drops. Use this for any list that can pass 1000 rows
// (the guests of a large event, every profile). `page` must apply a stable
// order (end with a unique column) and `.range(from, to)`. Throws if a page
// fails, so a caller never continues with part of a list.
export async function selectAll<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  pageSize = 1000,
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; from <= 200_000; from += pageSize) {
    const { data, error } = await page(from, from + pageSize - 1);
    if (error) throw new Error(`selectAll: ${error.message}`);
    const rows = data ?? [];
    all.push(...rows);
    if (rows.length < pageSize) break;
  }
  return all;
}

// Split a list for `.in(...)` filters: the values go in the URL, and a few
// hundred UUIDs is as long as a request line can safely be.
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
