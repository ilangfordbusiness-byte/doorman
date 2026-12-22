// Admin > Live: the live panel of an event night (src/components/admin/AdminLive.jsx).
// Admins only (requireAdmin); read-only, so nothing is written to the audit log.
//
//   { action: 'events', query? }   events to pick from: two days ago to two weeks
//                                  ahead, soonest first, or a title search
//   { action: 'snapshot', event_id }
//                                  admin_live_event (door, names, sales, database
//                                  health) plus the server's own numbers from
//                                  the metrics endpoint (_shared/liveMetrics.ts)
//
// The page polls `snapshot` every few seconds. The metrics endpoint is read at
// most once every METRICS_TTL_MS per function instance, so several admins
// watching at once do not multiply those reads.
import { json, preflight, requireAdmin, serviceClient } from '../_shared/db.ts';
import { type LiveMetrics, liveMetricsFrom } from '../_shared/liveMetrics.ts';

const METRICS_TTL_MS = 4000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let cached: { at: number; metrics: LiveMetrics | null } | null = null;

// Never throws: the panel shows the database numbers without the server's.
async function readMetrics(): Promise<LiveMetrics | null> {
  if (cached && Date.now() - cached.at < METRICS_TTL_MS) return cached.metrics;
  let metrics: LiveMetrics | null = null;
  try {
    const url = Deno.env.get('SUPABASE_URL');
    const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (url && key) {
      const res = await fetch(`${url}/customer/v1/privileged/metrics`, {
        headers: { Authorization: `Basic ${btoa(`service_role:${key}`)}` },
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) metrics = liveMetricsFrom(await res.text());
      else await res.body?.cancel();
    }
  } catch (e) {
    console.log('adminLive: metrics read failed:', e instanceof Error ? e.message : String(e));
  }
  cached = { at: Date.now(), metrics };
  return metrics;
}

function isoDay(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  try {
    const svc = serviceClient();
    const admin = await requireAdmin(req, svc);
    if (!admin) return json({ error: 'Forbidden' }, 403);

    const body = await req.json().catch(() => ({}));
    const action = body?.action;

    if (action === 'events') {
      const query = typeof body.query === 'string' ? body.query.trim().slice(0, 80) : '';
      let q = svc.from('events')
        .select('id, title, date, start_time, end_time, timezone, status, venue_name')
        .neq('status', 'cancelled');
      if (query) {
        // A title search over every date, newest first. % and _ typed by the
        // admin are matched as themselves.
        const like = query.replace(/[\\%_]/g, (c: string) => `\\${c}`);
        q = q.ilike('title', `%${like}%`).order('date', { ascending: false });
      } else {
        q = q.gte('date', isoDay(-2)).lte('date', isoDay(14)).order('date').order('start_time');
      }
      const { data, error } = await q.limit(40);
      if (error) return json({ error: error.message }, 500);
      return json({ events: data || [] });
    }

    if (action === 'snapshot') {
      const eventId = String(body.event_id || '');
      if (!UUID_RE.test(eventId)) return json({ error: 'event_id required' }, 400);
      const [{ data, error }, metrics] = await Promise.all([
        svc.rpc('admin_live_event', { p_event_id: eventId }),
        readMetrics(),
      ]);
      if (error) return json({ error: error.message }, 500);
      if (!data) return json({ error: 'Event not found' }, 404);
      return json({ ...data, metrics });
    }

    return json({ error: 'Unknown action' }, 400);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
