// The database server's own numbers for Admin > Live, read from the project's
// metrics endpoint (Prometheus text, https://<ref>.supabase.co/customer/v1/
// privileged/metrics, Basic auth with the service role). Pure parsing here, so
// it has unit tests (tests/unit/adminLive.test.mjs); the fetch is in
// adminLive/index.ts.
//
// CPU comes as two running totals (seconds idle, seconds in all modes, summed
// over every core). One reading cannot give a percentage: the page keeps the
// previous reading and works it out from the change (src/lib/adminLive.js).

export type LiveMetrics = {
  cpu_idle_seconds: number | null;
  cpu_total_seconds: number | null;
  mem_total_bytes: number | null;
  mem_available_bytes: number | null;
  api_pool_waiting: number | null;
  api_pool_max: number | null;
  api_pool_timeouts_total: number | null;
  realtime_subscriptions: number | null;
};

// "name{labels} value" lines; comments and blank lines skipped.
export function parsePrometheus(text: string): Map<string, { labels: string; value: number }[]> {
  const out = new Map<string, { labels: string; value: number }[]>();
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const space = line.lastIndexOf(' ');
    if (space <= 0) continue;
    const key = line.slice(0, space);
    const value = Number(line.slice(space + 1));
    if (!Number.isFinite(value)) continue;
    const brace = key.indexOf('{');
    const name = brace === -1 ? key : key.slice(0, brace);
    const labels = brace === -1 ? '' : key.slice(brace);
    const list = out.get(name);
    if (list) list.push({ labels, value });
    else out.set(name, [{ labels, value }]);
  }
  return out;
}

export function liveMetricsFrom(text: string): LiveMetrics {
  const m = parsePrometheus(text);
  const first = (name: string) => m.get(name)?.[0]?.value ?? null;
  const cpu = m.get('node_cpu_seconds_total') || [];
  let idle = 0;
  let total = 0;
  for (const { labels, value } of cpu) {
    total += value;
    if (labels.includes('mode="idle"')) idle += value;
  }
  return {
    cpu_idle_seconds: cpu.length ? idle : null,
    cpu_total_seconds: cpu.length ? total : null,
    mem_total_bytes: first('node_memory_MemTotal_bytes'),
    mem_available_bytes: first('node_memory_MemAvailable_bytes'),
    api_pool_waiting: first('pgrst_db_pool_waiting'),
    api_pool_max: first('pgrst_db_pool_max'),
    api_pool_timeouts_total: first('pgrst_db_pool_timeouts_total'),
    realtime_subscriptions: first('realtime_postgres_changes_client_subscriptions'),
  };
}
