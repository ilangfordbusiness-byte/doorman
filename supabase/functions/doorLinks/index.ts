// Door scanner links: a host gives someone a link that opens the door scanner
// for one event, with no account (rules in _shared/doorLink.ts; the scans
// themselves go to validateQR).
//
//   create { event_id, label }  -> { link }     signed-in manager of the event
//   list   { event_id }         -> { links }    signed-in manager of the event
//   revoke { id }               -> { link }     signed-in manager of the link's event
//   info   { token }            -> { state, … } anyone who holds the token
//
// "Manager" is the rule that already decides who runs the door staff roster:
// the SQL function is_event_manager (host, accepted co-host, owner or accepted
// member of the event's business, admin). It is called with the caller's own
// JWT, so the rule has one home. The table itself is read with the service
// role only. Tokens go to managers only, and only for links that still work.
import { createClient } from 'npm:@supabase/supabase-js@2';
import { getCaller, json, preflight, serviceClient } from '../_shared/db.ts';
import { doorLinkExpiresAt, doorLinkState, newDoorToken, resolveDoorLink, unknownDoorLink } from '../_shared/doorLink.ts';
import { doorRateGate, doorRateLimitedBody } from '../_shared/doorRate.ts';

const MAX_LABEL = 60;
// Working links for one event. A door has a few scanners, not hundreds.
const MAX_ACTIVE_LINKS = 30;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Does the caller manage this event? Asked of the database as the caller.
async function isEventManager(req: Request, eventId: string): Promise<boolean> {
  const asCaller = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    {
      auth: { persistSession: false },
      global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
    },
  );
  const { data, error } = await asCaller.rpc('is_event_manager', { eid: eventId });
  if (error) {
    console.log('is_event_manager failed:', error.message);
    return false;
  }
  return data === true;
}

// What a manager sees for one link.
// deno-lint-ignore no-explicit-any
function managerView(link: any, event: any, checkedIn: number) {
  const state = doorLinkState(link, event);
  return {
    id: link.id,
    label: link.label,
    state,
    // The token of a link that no longer works is of no use to anyone.
    token: state === 'ok' ? link.token : null,
    created_at: link.created_at,
    revoked_at: link.revoked_at,
    last_used_at: link.last_used_at,
    // Guests who are checked in now and were checked in through this link.
    checked_in_count: checkedIn,
  };
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  try {
    const svc = serviceClient();
    // deno-lint-ignore no-explicit-any
    let body: any;
    try {
      body = await req.json();
    } catch {
      body = null;
    }
    if (!body || typeof body !== 'object') return json({ error: 'Invalid request' }, 400);
    const { action } = body;

    // The scanner page asks what the link is for. The token is the permission;
    // a link that does not work gets its state and nothing about the event.
    // Counted like a scan (_shared/doorRate.ts): for each link, and for each
    // address that sends tokens we do not know.
    if (action === 'info') {
      const gate = await doorRateGate(svc, req, body.token);
      if (gate === 'limited') {
        const limited = doorRateLimitedBody();
        return json({ state: 'limited', ...limited }, 429, { 'Retry-After': String(limited.retry_after) });
      }
      const check = gate === 'unknown' ? unknownDoorLink() : await resolveDoorLink(svc, body.token);
      if (check.state !== 'ok') return json({ state: check.state, error: check.error });
      return json({
        state: 'ok',
        event_id: check.event.id,
        event_title: check.event.title,
        event_date: check.event.date,
        start_time: check.event.start_time,
        label: check.link.label,
        expires_at: doorLinkExpiresAt(check.event).toISOString(),
      });
    }

    if (!['create', 'list', 'revoke'].includes(action)) return json({ error: 'Unknown action' }, 400);

    const user = await getCaller(req, svc);
    if (!user) return json({ error: 'Unauthorized' }, 401);

    // revoke names the link; the event comes from the link row. A made-up id
    // gets the same answer as a real id of an event the caller does not manage.
    // deno-lint-ignore no-explicit-any
    let target: any = null;
    let eventId = body.event_id;
    if (action === 'revoke') {
      eventId = null;
      if (typeof body.id === 'string' && UUID_RE.test(body.id)) {
        const { data } = await svc.from('event_door_links').select('*').eq('id', body.id).maybeSingle();
        target = data;
        eventId = data?.event_id ?? null;
      }
    }
    if (typeof eventId !== 'string' || !UUID_RE.test(eventId) || !(await isEventManager(req, eventId))) {
      return json({ error: 'Not authorized for this event' }, 403);
    }

    const { data: event } = await svc.from('events')
      .select('id, title, date, start_time, end_time, timezone, status').eq('id', eventId).maybeSingle();
    if (!event) return json({ error: 'Event not found' }, 404);

    if (action === 'create') {
      const label = typeof body.label === 'string' ? body.label.replace(/\s+/g, ' ').trim() : '';
      if (!label) return json({ error: 'Give the link a name, for example "Front door"' }, 400);
      if (label.length > MAX_LABEL) return json({ error: `The name can have ${MAX_LABEL} characters at most` }, 400);
      const eventState = doorLinkState({ revoked_at: null }, event);
      if (eventState === 'cancelled') return json({ error: 'This event was cancelled' }, 400);
      if (eventState === 'expired') return json({ error: 'This event is over, so a scanner link would not work' }, 400);
      const { count } = await svc.from('event_door_links')
        .select('id', { count: 'exact', head: true }).eq('event_id', eventId).is('revoked_at', null);
      if ((count ?? 0) >= MAX_ACTIVE_LINKS) {
        return json({ error: `An event can have ${MAX_ACTIVE_LINKS} scanner links. Turn one off first.` }, 400);
      }
      const { data: link, error } = await svc.from('event_door_links')
        .insert({ event_id: eventId, label, token: newDoorToken(), created_by: user.id })
        .select('*').single();
      if (error) throw new Error(error.message);
      return json({ link: managerView(link, event, 0) });
    }

    if (action === 'revoke') {
      // Guarded so the first revoke time is kept if the button is tapped twice.
      await svc.from('event_door_links')
        .update({ revoked_at: new Date().toISOString() }).eq('id', target.id).is('revoked_at', null);
      const { data: link, error } = await svc.from('event_door_links').select('*').eq('id', target.id).single();
      if (error) throw new Error(error.message);
      if (!link.revoked_at) throw new Error('The link could not be turned off');
      return json({ link: managerView(link, event, 0) });
    }

    // list
    const { data: links, error } = await svc.from('event_door_links')
      .select('*').eq('event_id', eventId).order('created_at', { ascending: true });
    if (error) throw new Error(error.message);
    const counts = await Promise.all((links ?? []).map(async (l) => {
      const { count } = await svc.from('guestlist_entries')
        .select('id', { count: 'exact', head: true }).eq('checked_in_via_link', l.id);
      return count ?? 0;
    }));
    return json({ links: (links ?? []).map((l, i) => managerView(l, event, counts[i])) });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
