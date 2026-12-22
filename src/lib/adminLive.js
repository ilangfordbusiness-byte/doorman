// Rules of Admin > Live (src/components/admin/AdminLive.jsx), kept free of
// React and imports so tests/unit/adminLive.test.mjs runs them as they are.
// The snapshot comes from the adminLive edge function: admin_live_event plus
// `metrics` (supabase/functions/_shared/liveMetrics.ts), which may be null.

export const POLL_MS = 5000;

// CPU busy % between two readings of the server's running totals, or null
// when there is no earlier reading, or the counters went back (a restart).
export function cpuPercent(prev, cur) {
  const pi = prev?.cpu_idle_seconds, pt = prev?.cpu_total_seconds;
  const ci = cur?.cpu_idle_seconds, ct = cur?.cpu_total_seconds;
  if (![pi, pt, ci, ct].every((v) => typeof v === "number" && Number.isFinite(v))) return null;
  const dTotal = ct - pt;
  const dIdle = ci - pi;
  if (dTotal <= 0 || dIdle < 0) return null;
  return clamp(100 * (1 - dIdle / dTotal), 0, 100);
}

export function memPercent(metrics) {
  const total = metrics?.mem_total_bytes, avail = metrics?.mem_available_bytes;
  if (!(total > 0) || typeof avail !== "number") return null;
  return clamp(100 * (1 - avail / total), 0, 100);
}

// "ok", "warn" or "bad" for each number the health strip shows, and the
// worst of them for the banner. Thresholds: what was comfortable on the
// Small compute on 21 Dec 2026, and what needed attention.
export const LIMITS = {
  cpu: [55, 75],          // %
  mem: [70, 85],          // %
  conns: [0.6, 0.8],      // share of max_connections
  poolWaiting: [1, 5],    // API requests queued for a database connection
  slow: [2, 4],           // queries running over a second
};

/** @param {number | null} v @param {number[]} limits [warn, bad] */
function level(v, [warn, bad]) {
  if (v == null || !Number.isFinite(v)) return "ok";
  if (v >= bad) return "bad";
  if (v >= warn) return "warn";
  return "ok";
}

export function healthLevels(snapshot, cpu) {
  const h = snapshot?.health || {};
  const m = snapshot?.metrics || null;
  const conns = h.max_connections > 0 ? h.connections / h.max_connections : null;
  const levels = {
    cpu: level(cpu, LIMITS.cpu),
    mem: level(memPercent(m), LIMITS.mem),
    conns: level(conns, LIMITS.conns),
    pool: level(m?.api_pool_waiting ?? null, LIMITS.poolWaiting),
    slow: level(h.slow_queries ?? null, LIMITS.slow),
    bg: (h.bg_errors_15m ?? 0) > 0 ? "warn" : "ok",
    cron: (h.cron_failed_15m ?? 0) > 0 ? "warn" : "ok",
  };
  return levels;
}

export function worstLevel(levels) {
  const all = Object.values(levels || {});
  if (all.includes("bad")) return "bad";
  if (all.includes("warn")) return "warn";
  return "ok";
}

// The door has gone quiet: during the first three hours of the night, at least
// 20 minutes after doors, with many guests still to arrive, and two check-ins
// or fewer in the last 15 minutes. On 21 Dec 2026 scanning stopped at about
// 23:40 with most of the list still outside; this would have said so by 23:55.
export const QUIET = { afterStartMin: 20, windowHours: 3, maxCheckins15m: 2, minToArrive: 20, minToArriveShare: 0.1 };

export function doorQuiet(snapshot, nowMs = Date.now()) {
  const start = Date.parse(snapshot?.event?.starts_at);
  const door = snapshot?.door;
  if (!Number.isFinite(start) || !door) return false;
  if (nowMs < start + QUIET.afterStartMin * 60_000) return false;
  if (nowMs > start + QUIET.windowHours * 3_600_000) return false;
  const onList = Number(door.on_list) || 0;
  const toArrive = onList - (Number(door.checked_in) || 0);
  if (toArrive < Math.max(QUIET.minToArrive, Math.ceil(onList * QUIET.minToArriveShare))) return false;
  return (Number(door.checkins_15m) || 0) <= QUIET.maxCheckins15m;
}

// "now", "4 min ago", "1 h 5 min ago" from an ISO time; "" when there is none.
export function ago(iso, nowMs = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const min = Math.floor(Math.max(0, nowMs - t) / 60_000);
  if (min < 1) return "now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return `${h} h${min % 60 ? ` ${min % 60} min` : ""} ago`;
}

// Night status for the header: "before", "live" (doors open to the end) or "over".
export function nightPhase(snapshot, nowMs = Date.now()) {
  const start = Date.parse(snapshot?.event?.starts_at);
  const end = Date.parse(snapshot?.event?.ends_at);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "before";
  if (nowMs < start) return "before";
  if (nowMs <= end) return "live";
  return "over";
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}
