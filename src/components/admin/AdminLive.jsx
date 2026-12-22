import { useEffect, useRef, useState } from "react";
import { Activity, Bell, BellOff, Radio, Search, Users as UsersIcon } from "lucide-react";
import { api } from "@/api/data";
import { formatMoney } from "@/lib/money";
import { Input } from "@/components/ui/input";
import LoadingSpinner from "@/components/LoadingSpinner";
import { POLL_MS, ago, cpuPercent, doorQuiet, healthLevels, memPercent, nightPhase, worstLevel } from "@/lib/adminLive";

// Admin > Live: one event night as it happens. Door (checked in, still to
// arrive, the pace, who is scanning, the last names in), sales, and the
// health of the database. Polls every POLL_MS while the tab is visible.
// Everything comes from the adminLive edge function (admins only).

const EVENT_KEY = "doorman.adminLiveEvent";

const LEVEL_STYLE = {
  ok: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
  warn: "border-amber-500/40 bg-amber-500/10 text-amber-300",
  bad: "border-red-500/50 bg-red-500/15 text-red-300",
};

export default function AdminLive() {
  const [eventId, setEventId] = useState(() => {
    try { return window.localStorage.getItem(EVENT_KEY) || null; } catch { return null; }
  });
  const [events, setEvents] = useState(null);
  const [query, setQuery] = useState("");
  const [snap, setSnap] = useState(null);
  const [error, setError] = useState(null);
  const [cpu, setCpu] = useState(null);
  const [sound, setSound] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const prevMetrics = useRef(null);
  const lastAlert = useRef("");

  // The picker: events from two days ago to two weeks ahead, or a search.
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      api.admin.live.events(query)
        .then((list) => {
          if (!live) return;
          setEvents(list);
          // First visit: pick tonight's event (the first one from today on).
          if (!eventId && !query && list.length) {
            const today = new Date().toISOString().slice(0, 10);
            pick((list.find((e) => e.date >= today) || list[0]).id);
          }
        })
        .catch((e) => live && setError(e.message));
    }, query ? 300 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [query]);

  function pick(id) {
    setEventId(id);
    setSnap(null);
    setCpu(null);
    prevMetrics.current = null;
    lastAlert.current = "";
    try { window.localStorage.setItem(EVENT_KEY, id); } catch { /* not remembered */ }
  }

  // Poll the snapshot while the page is visible.
  useEffect(() => {
    if (!eventId) return undefined;
    let live = true;
    let timer = null;
    let busy = false; // one request at a time: a show while one runs must not start a second loop
    async function tick() {
      if (busy) return;
      busy = true;
      if (document.visibilityState === "visible") {
        try {
          const s = await api.admin.live.snapshot(eventId);
          if (!live) return;
          setSnap(s);
          setError(null);
          if (s?.metrics) {
            const c = cpuPercent(prevMetrics.current, s.metrics);
            if (c != null) setCpu(c);
            prevMetrics.current = s.metrics;
          }
        } catch (e) {
          if (live) setError(e.message);
        }
        if (live) setNow(Date.now());
      }
      busy = false;
      if (live) timer = setTimeout(tick, POLL_MS);
    }
    tick();
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        clearTimeout(timer);
        tick();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [eventId]);

  const levels = snap ? healthLevels(snap, cpu) : null;
  const worst = levels ? worstLevel(levels) : "ok";
  const quiet = snap ? doorQuiet(snap, now) : false;
  const phase = snap ? nightPhase(snap, now) : "before";

  // A beep when something new needs attention (sound on, this tab open).
  useEffect(() => {
    const key = `${quiet ? "quiet" : ""}${worst === "bad" ? "bad" : ""}`;
    if (key && key !== lastAlert.current && sound) beep();
    lastAlert.current = key;
  }, [quiet, worst, sound]);

  return (
    <div className="space-y-4" data-testid="admin-live">
      <EventPicker events={events} eventId={eventId} query={query} onQuery={setQuery} onPick={pick} />

      {!eventId && events && events.length === 0 && (
        <p className="text-sm text-muted-foreground text-center py-8">No events in the next two weeks. Search by name.</p>
      )}
      {eventId && !snap && !error && <LoadingSpinner />}
      {error && <p className="text-sm text-red-400 rounded-xl border border-red-500/40 bg-red-500/10 p-3">Couldn&apos;t load: {error}</p>}

      {snap && (
        <>
          <Banner snap={snap} phase={phase} worst={worst} quiet={quiet} sound={sound} onSound={() => setSound((s) => !s)} now={now} />
          <DoorHero door={snap.door} quiet={quiet} now={now} />
          <Timeline points={snap.timeline} tz={snap.event.timezone} />
          <div className="grid gap-4 md:grid-cols-2">
            <Scanners list={snap.scanners} now={now} />
            <Sales sales={snap.sales} buyer={snap.last_buyer} now={now} />
          </div>
          <Names list={snap.names} tz={snap.event.timezone} />
          <Health snap={snap} cpu={cpu} levels={levels} />
        </>
      )}
    </div>
  );
}

function EventPicker({ events, eventId, query, onQuery, onPick }) {
  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
        <Input value={query} onChange={(e) => onQuery(e.target.value)} placeholder="Search events" className="pl-9" />
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1">
        {(events || []).map((e) => (
          <button
            key={e.id}
            type="button"
            onClick={() => onPick(e.id)}
            className={`shrink-0 rounded-full border px-3 py-1.5 text-xs font-semibold ${e.id === eventId ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground"}`}
          >
            {e.title} · {shortDate(e.date)}
          </button>
        ))}
      </div>
    </div>
  );
}

function Banner({ snap, phase, worst, quiet, sound, onSound, now }) {
  const style = quiet || worst !== "ok" ? LEVEL_STYLE[worst === "bad" ? "bad" : "warn"] : LEVEL_STYLE.ok;
  const lines = [];
  if (quiet) lines.push("Door has gone quiet: few check-ins while many are still to arrive. Check the scanners.");
  if (worst === "bad") lines.push("The database is under strain. See Health below.");
  else if (worst === "warn") lines.push("Something to watch in Health below.");
  const ev = snap.event;
  return (
    <div className={`rounded-2xl border p-4 ${style}`}>
      <div className="flex items-start gap-3">
        <Radio className={`w-5 h-5 mt-0.5 shrink-0 ${phase === "live" ? "animate-pulse" : ""}`} />
        <div className="min-w-0 flex-1">
          <p className="font-heading font-bold text-white truncate">{ev.title}</p>
          <p className="text-xs opacity-90">
            {phase === "live" ? "Live now" : phase === "over" ? "Over" : "Not started"} · {shortDate(ev.date)} {String(ev.start_time).slice(0, 5)}
            {ev.end_time ? `–${String(ev.end_time).slice(0, 5)}` : ""} · updated {ago(snap.now, now) || "now"}
          </p>
          {lines.map((l) => <p key={l} className="text-sm font-semibold mt-2">{l}</p>)}
        </div>
        <button type="button" onClick={onSound} title={sound ? "Sound alerts on" : "Sound alerts off"} className="rounded-full p-2 hover:bg-white/10">
          {sound ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
        </button>
      </div>
    </div>
  );
}

function DoorHero({ door, quiet, now }) {
  const onList = door.on_list || 0;
  const pct = onList ? Math.round((100 * door.checked_in) / onList) : 0;
  return (
    <div className={`rounded-2xl border p-4 ${quiet ? "border-amber-500/40" : "border-border"} bg-card`}>
      <div className="flex items-end justify-between gap-3">
        <div>
          <p className="text-xs text-muted-foreground">Checked in</p>
          <p className="font-heading font-extrabold text-4xl text-white" data-testid="live-checked-in">
            {door.checked_in}<span className="text-lg text-muted-foreground font-bold"> / {onList}</span>
          </p>
        </div>
        <div className="text-right text-sm">
          <p><span className="font-bold text-white">{Math.max(0, onList - door.checked_in)}</span> <span className="text-muted-foreground">still to arrive</span></p>
          <p><span className="font-bold text-white">{door.checkins_5m}</span> <span className="text-muted-foreground">in 5 min</span> · <span className="font-bold text-white">{door.checkins_15m}</span> <span className="text-muted-foreground">in 15 min</span></p>
          <p className="text-xs text-muted-foreground">Last in {ago(door.last_checkin_at, now) || "none yet"}</p>
        </div>
      </div>
      <div className="mt-3 h-2 rounded-full bg-muted overflow-hidden">
        <div className="h-full bg-primary" style={{ width: `${pct}%` }} />
      </div>
      {door.requested > 0 && <p className="text-xs text-muted-foreground mt-2">{door.requested} waiting for approval</p>}
    </div>
  );
}

function Timeline({ points, tz }) {
  const max = Math.max(1, ...(points || []).map((p) => p.n));
  return (
    <div className="rounded-2xl border border-border bg-card p-4">
      <p className="text-xs text-muted-foreground mb-2">Check-ins per 5 minutes, last 3 hours</p>
      <div className="flex items-end gap-[2px] h-20">
        {(points || []).map((p) => (
          <div key={p.t} className="flex-1 bg-primary opacity-80 rounded-t-sm min-h-[2px]" style={{ height: `${(100 * p.n) / max}%` }} title={`${time(p.t, tz)}: ${p.n}`} />
        ))}
      </div>
      <div className="flex justify-between text-[10px] text-muted-foreground mt-1">
        <span>{points?.length ? time(points[0].t, tz) : ""}</span>
        <span>{points?.length ? time(points[points.length - 1].t, tz) : ""}</span>
      </div>
    </div>
  );
}

function Scanners({ list, now }) {
  return (
    <div className="rounded-2xl border border-border bg-card p-4">
      <p className="text-xs text-muted-foreground mb-2 flex items-center gap-1"><UsersIcon className="w-3.5 h-3.5" /> Who&apos;s scanning</p>
      {!list?.length && <p className="text-sm text-muted-foreground">No one has scanned yet.</p>}
      <ul className="space-y-1.5">
        {(list || []).map((s) => (
          <li key={`${s.who}-${s.last_at}`} className="flex items-center justify-between gap-2 text-sm">
            <span className="truncate text-white">{s.who}</span>
            <span className="shrink-0 text-muted-foreground">
              <span className="font-semibold text-white">{s.total}</span> · {s.last_15m} in 15 min · {ago(s.last_at, now)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Sales({ sales, buyer, now }) {
  return (
    <div className="rounded-2xl border border-border bg-card p-4">
      <p className="text-xs text-muted-foreground mb-2">Ticket sales</p>
      <p className="text-sm">
        <span className="font-heading font-bold text-2xl text-white">{sales.tickets}</span>
        <span className="text-muted-foreground"> tickets · </span>
        <span className="font-semibold text-white">{formatMoney(sales.gross_minor, sales.currency)}</span>
      </p>
      <p className="text-xs text-muted-foreground">{sales.tickets_1h} in the last hour</p>
      {buyer && (
        <p className="text-sm mt-2">
          <span className="text-muted-foreground">Last: </span>
          <span className="text-white font-medium">{buyer.name}</span>
          <span className="text-muted-foreground"> · {buyer.quantity}× {buyer.tier || "ticket"} · {ago(buyer.at, now)}</span>
        </p>
      )}
    </div>
  );
}

function Names({ list, tz }) {
  return (
    <div className="rounded-2xl border border-border bg-card p-4">
      <p className="text-xs text-muted-foreground mb-2">Last in ({list?.length || 0})</p>
      {!list?.length && <p className="text-sm text-muted-foreground">No one is checked in yet.</p>}
      <ul className="max-h-64 overflow-y-auto divide-y divide-border/50">
        {(list || []).map((n, i) => (
          <li key={`${n.at}-${i}`} className="flex justify-between gap-2 py-1.5 text-sm">
            <span className="truncate text-white">{n.name}{n.plus_one_name ? <span className="text-muted-foreground"> +1 {n.plus_one_name}</span> : null}</span>
            <span className="shrink-0 text-muted-foreground tabular-nums">{time(n.at, tz)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Health({ snap, cpu, levels }) {
  const h = snap.health || {};
  const m = snap.metrics;
  const mem = memPercent(m);
  const cells = [
    ["CPU", cpu == null ? (m ? "measuring" : "–") : `${Math.round(cpu)}%`, levels.cpu],
    ["Memory", mem == null ? "–" : `${Math.round(mem)}%${m?.mem_total_bytes ? ` of ${gb(m.mem_total_bytes)}` : ""}`, levels.mem],
    ["Connections", `${h.connections} of ${h.max_connections}`, levels.conns],
    ["API queue", m?.api_pool_waiting == null ? "–" : String(m.api_pool_waiting), levels.pool],
    ["Slow queries", String(h.slow_queries ?? "–"), levels.slow],
    ["Background errors", h.bg_errors_15m == null ? "–" : `${h.bg_errors_15m} in 15 min`, levels.bg],
    ["Failed jobs", h.cron_failed_15m == null ? "–" : `${h.cron_failed_15m} in 15 min`, levels.cron],
    ["Live connections", m?.realtime_subscriptions == null ? "–" : String(m.realtime_subscriptions), "ok"],
  ];
  return (
    <div className="rounded-2xl border border-border bg-card p-4">
      <p className="text-xs text-muted-foreground mb-2 flex items-center gap-1"><Activity className="w-3.5 h-3.5" /> Health</p>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        {cells.map(([label, value, lvl]) => (
          <div key={label} className={`rounded-xl border px-3 py-2 ${LEVEL_STYLE[lvl]}`}>
            <p className="text-[11px] opacity-80">{label}</p>
            <p className="text-sm font-bold text-white">{value}</p>
          </div>
        ))}
      </div>
      <p className="text-xs text-muted-foreground mt-2">
        {m
          ? "CPU, memory and the API queue come from the server about once a minute; the rest every few seconds."
          : "Server numbers (CPU, memory, API queue) are not available right now."}
      </p>
    </div>
  );
}

function shortDate(d) {
  if (!d) return "";
  const dt = new Date(`${d}T12:00:00`);
  return dt.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}

// Clock times on the event's own clock (an admin abroad sees door times).
function time(iso, tz) {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  try {
    return t.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz || undefined });
  } catch {
    return t.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  }
}

function gb(bytes) {
  const v = bytes / 1024 ** 3;
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} GB`;
}

// A short two-tone beep (no sound file). Browsers allow it after the admin
// has clicked the bell, which is how sound gets turned on.
function beep() {
  try {
    // Older Safari has only the prefixed name.
    const Ctx = window.AudioContext || /** @type {any} */ (window).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    [880, 660].forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      g.gain.value = 0.15;
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + i * 0.25);
      o.stop(ctx.currentTime + i * 0.25 + 0.2);
    });
    setTimeout(() => ctx.close().catch(() => {}), 1000);
  } catch { /* no sound */ }
}
