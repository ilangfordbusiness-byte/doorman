// Unit tests for Admin > Live: the metrics parser of the adminLive edge function
// (supabase/functions/_shared/liveMetrics.ts) and the page's rules
// (src/lib/adminLive.js). Run: npm run test:unit
import test from "node:test";
import assert from "node:assert/strict";
import { liveMetricsFrom, parsePrometheus } from "../../supabase/functions/_shared/liveMetrics.ts";
import { ago, cpuPercent, doorQuiet, healthLevels, memPercent, nightPhase, worstLevel } from "../../src/lib/adminLive.js";

const SAMPLE = `# HELP node_cpu_seconds_total Seconds the CPUs spent in each mode.
# TYPE node_cpu_seconds_total counter
node_cpu_seconds_total{cpu="0",mode="idle",service_type="db"} 100
node_cpu_seconds_total{cpu="0",mode="user",service_type="db"} 30
node_cpu_seconds_total{cpu="1",mode="idle",service_type="db"} 120
node_cpu_seconds_total{cpu="1",mode="system",service_type="db"} 10
node_memory_MemTotal_bytes{service_type="db"} 2000
node_memory_MemAvailable_bytes{service_type="db"} 500
pgrst_db_pool_waiting 3
pgrst_db_pool_max 10
pgrst_db_pool_timeouts_total 0
realtime_postgres_changes_client_subscriptions 42
broken_line_without_value
weird_value NaN
`;

test("liveMetricsFrom reads the numbers the panel uses", () => {
  const m = liveMetricsFrom(SAMPLE);
  assert.deepEqual(m, {
    cpu_idle_seconds: 220, cpu_total_seconds: 260,
    mem_total_bytes: 2000, mem_available_bytes: 500,
    api_pool_waiting: 3, api_pool_max: 10, api_pool_timeouts_total: 0,
    realtime_subscriptions: 42,
  });
  assert.equal(parsePrometheus(SAMPLE).get("weird_value"), undefined);
  const empty = liveMetricsFrom("");
  assert.equal(empty.cpu_total_seconds, null);
  assert.equal(empty.mem_total_bytes, null);
});

test("cpuPercent comes from the change between two readings", () => {
  const a = { cpu_idle_seconds: 220, cpu_total_seconds: 260 };
  const b = { cpu_idle_seconds: 230, cpu_total_seconds: 300 }; // 10 idle of 40
  assert.equal(cpuPercent(a, b), 75);
  assert.equal(cpuPercent(null, b), null);
  assert.equal(cpuPercent(b, a), null); // counters went back: a restart
  assert.equal(cpuPercent(a, a), null);
  assert.equal(cpuPercent(a, { cpu_idle_seconds: null, cpu_total_seconds: 1 }), null);
});

test("memPercent and the health levels", () => {
  assert.equal(memPercent({ mem_total_bytes: 2000, mem_available_bytes: 500 }), 75);
  assert.equal(memPercent(null), null);
  const calm = { health: { connections: 20, max_connections: 90, slow_queries: 0, bg_errors_15m: 0, cron_failed_15m: 0 },
    metrics: { mem_total_bytes: 100, mem_available_bytes: 60, api_pool_waiting: 0 } };
  assert.equal(worstLevel(healthLevels(calm, 20)), "ok");
  assert.equal(healthLevels(calm, 60).cpu, "warn");
  assert.equal(healthLevels(calm, 80).cpu, "bad");
  const busy = { ...calm, health: { ...calm.health, connections: 75 } };
  assert.equal(healthLevels(busy, 10).conns, "bad");
  const errs = { ...calm, health: { ...calm.health, bg_errors_15m: 2 } };
  assert.equal(worstLevel(healthLevels(errs, 10)), "warn");
  // No metrics (the endpoint did not answer): the database numbers still count.
  assert.equal(worstLevel(healthLevels({ health: calm.health, metrics: null }, null)), "ok");
});

test("doorQuiet: only while guests are still to arrive early in the night", () => {
  const start = Date.parse("2026-12-21T23:00:00Z");
  const snap = (door) => ({ event: { starts_at: "2026-12-21T23:00:00Z" }, door });
  const quiet = { on_list: 814, checked_in: 94, checkins_15m: 1 };
  const min = 60_000;
  assert.equal(doorQuiet(snap(quiet), start + 10 * min), false); // too early
  assert.equal(doorQuiet(snap(quiet), start + 55 * min), true);  // 23:55 on the night
  assert.equal(doorQuiet(snap(quiet), start + 181 * min), false); // past the window
  assert.equal(doorQuiet(snap({ ...quiet, checkins_15m: 3 }), start + 55 * min), false);
  // Nearly everyone is in: a quiet door is expected.
  assert.equal(doorQuiet(snap({ on_list: 814, checked_in: 800, checkins_15m: 0 }), start + 55 * min), false);
  // A small list: 10% would be under 20, so 20 still to arrive are needed.
  assert.equal(doorQuiet(snap({ on_list: 30, checked_in: 15, checkins_15m: 0 }), start + 55 * min), false);
  assert.equal(doorQuiet(snap({ on_list: 30, checked_in: 5, checkins_15m: 0 }), start + 55 * min), true);
  assert.equal(doorQuiet(null, start), false);
});

test("ago and nightPhase", () => {
  const now = Date.parse("2026-12-22T00:30:00Z");
  assert.equal(ago("2026-12-22T00:29:40Z", now), "now");
  assert.equal(ago("2026-12-22T00:26:00Z", now), "4 min ago");
  assert.equal(ago("2026-12-21T23:25:00Z", now), "1 h 5 min ago");
  assert.equal(ago("2026-12-21T23:30:00Z", now), "1 h ago");
  assert.equal(ago(null, now), "");
  const ev = { event: { starts_at: "2026-12-21T23:00:00Z", ends_at: "2026-12-22T03:00:00Z" } };
  assert.equal(nightPhase(ev, Date.parse("2026-12-21T22:00:00Z")), "before");
  assert.equal(nightPhase(ev, now), "live");
  assert.equal(nightPhase(ev, Date.parse("2026-12-22T04:00:00Z")), "over");
});
