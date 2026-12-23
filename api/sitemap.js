// GET /sitemap.xml (vercel.json rewrites it here): the home page, the privacy
// page and every public event that is not over (published, is_public). A
// private event is never listed, even one its host put on Discover: Discover
// is inside the app, a search engine is in front of everyone, and a private
// night should not bring strangers to its page. Read with the anon key, so
// row-level security applies as well. Cached for an hour.
const SUPABASE_URL = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || "";
const ANON = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || "";
const DOMAIN = "https://thedoorman.app";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const xmlEscape = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function urlEntry(loc, lastmod) {
  const mod = lastmod && !Number.isNaN(Date.parse(lastmod)) ? `<lastmod>${new Date(lastmod).toISOString().slice(0, 10)}</lastmod>` : "";
  return `  <url><loc>${xmlEscape(loc)}</loc>${mod}</url>`;
}

async function liveEvents() {
  if (!SUPABASE_URL || !ANON) return [];
  // Yesterday in UTC: a night that started yesterday may still be on.
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString().slice(0, 10);
  const query = [
    "select=id,updated_at",
    "status=eq.published",
    "is_public=eq.true",
    `date=gte.${since}`,
    "order=date.asc",
    "limit=2000",
  ].join("&");
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/events?${query}`, {
      headers: { apikey: ANON, Authorization: `Bearer ${ANON}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return [];
    const rows = await r.json();
    return Array.isArray(rows) ? rows.filter((e) => UUID.test(String(e?.id || ""))) : [];
  } catch {
    return [];
  }
}

export default async function handler(req, res) {
  const events = await liveEvents();
  const body = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    urlEntry(`${DOMAIN}/`),
    urlEntry(`${DOMAIN}/privacy`),
    ...events.map((e) => urlEntry(`${DOMAIN}/event/${e.id}`, e.updated_at)),
    "</urlset>",
    "",
  ].join("\n");
  res.setHeader("Content-Type", "application/xml; charset=utf-8");
  res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400");
  res.status(200).send(body);
}
