// Doorman scanner: validates a QR payload and (on action=check_in) atomically
// checks the guest in. Only the host, accepted co-hosts, or registered staff
// of that event may scan. The three QR wire formats (static, live JSON, compact
// live) are parsed in _shared/qrCode.ts. The first two are unchanged from the
// original app, so old app builds, ticket emails and Wallet passes keep working.
//
// A second way to be authorized: a door scanner link (_shared/doorLink.ts). A
// request with the `x-door-link` header is judged by that link alone, and any
// user session on it is ignored. A link holder can validate and check in passes
// of the link's event only, has no name-based check-in, gets no guest email,
// and can undo only a check-in made through the same link. Link requests are
// rate limited (_shared/doorRate.ts); requests from signed-in staff are not.
//
// Every answer about a pass carries `entry_id` and the ticket it is for
// (`ticket_name`, `ticket_note`: the tier's name and description, both public
// on the event page). Signed-in staff also get how the guest got on the list
// (`entry_source`) and their Instagram; a link holder does not. The speed
// scanner checks in straight from the scan (action=check_in), so this one
// answer is all the door sees.
import { getCaller, json, preflight, serviceClient } from '../_shared/db.ts';
import { DOOR_LINK_HEADER, doorLinkStatus, resolveDoorLink, touchDoorLink, unknownDoorLink } from '../_shared/doorLink.ts';
import { doorRateGate, doorRateLimitedBody } from '../_shared/doorRate.ts';
import { eventZone } from '../_shared/eventTime.ts';
import { COMPACT_SIG_CHARS, parseQrData } from '../_shared/qrCode.ts';
import { LIVE_QR_TOL, LIVE_QR_VERSION, liveQrSig, liveQrWindow, sigEqual } from '../_shared/tickets.ts';

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  try {
    const svc = serviceClient();
    // The body is read first (no network): the entry read below can then go
    // out at the same time as the caller checks. Nothing about the entry is
    // answered until the caller is known, so a caller who is not allowed in
    // learns nothing, not even whether a code is real.
    // deno-lint-ignore no-explicit-any
    const body: any = await req.json().catch(() => ({}));
    const { qr_data, guestlist_entry_id, action } = body ?? {};
    const parsed = guestlist_entry_id || !qr_data ? null : parseQrData(qr_data, LIVE_QR_VERSION);
    const wantedId = guestlist_entry_id || (parsed && parsed.kind !== 'invalid' ? parsed.gid : null);
    const entryRead = wantedId ? readEntry(svc, wantedId) : Promise.resolve(null);

    // `door` is set for a door scanner link, `user` for a signed-in caller:
    // never both. A header that is present but not a working link is refused
    // here and does not fall back to the session.
    // deno-lint-ignore no-explicit-any
    let user: any = null;
    // deno-lint-ignore no-explicit-any
    let door: any = null;
    const linkToken = req.headers.get(DOOR_LINK_HEADER);
    if (linkToken !== null) {
      // Link requests are counted (one SQL call); signed-in staff are not. The
      // link is looked up at the same time, but the count decides first: over
      // the limit, or a token that is not a link's, and the lookup is unused.
      const [gate, looked] = await Promise.all([
        doorRateGate(svc, req, linkToken),
        resolveDoorLink(svc, linkToken).then((c) => ({ c }), (err) => ({ err })),
      ]);
      if (gate === 'limited') {
        const limited = doorRateLimitedBody();
        return json(limited, 429, { 'Retry-After': String(limited.retry_after) });
      }
      // deno-lint-ignore no-explicit-any
      const resolved = looked as any;
      if (gate !== 'unknown' && resolved.err) throw resolved.err;
      const check = gate === 'unknown' ? unknownDoorLink() : resolved.c;
      if (check.state !== 'ok') {
        return json({ valid: false, link_state: check.state, error: check.error }, doorLinkStatus(check.state));
      }
      door = check.link;
    } else {
      user = await getCaller(req, svc);
      if (!user) return json({ error: 'Unauthorized' }, 401);
    }

    // A light call the scanner makes when it opens, so the first guest does
    // not wait for this function to start. Answered once the caller is known.
    if (action === 'ping') return json({ ok: true });

    // event_id is the event the scanner is open for. It stays optional: iOS 1.0
    // and 1.0.1 send only qr_data, and the door list sends only guestlist_entry_id.
    // A link is for one event: that event is the scanner's event, whatever the
    // request says, so the cross-check below always runs for a link.
    const event_id = door ? door.event_id : body.event_id;

    // Name-based check-in is for signed-in staff. A link holder must hold a
    // real pass: without this, a link could check in any entry id of the event.
    if (door && guestlist_entry_id) {
      return json({ valid: false, error: 'A scanner link can only scan passes' }, 403);
    }

    // Two ways in: a scanned QR payload, or a bare guestlist entry id chosen from
    // an authorized manager/staff door list (name-based check-in). The entry-id
    // path skips the qr_secret/forgery check — the caller is authorized below and
    // can't read qr_secret anyway — but is otherwise identical.
    let entry, eid, gid;
    // Whether this scan carried a current rotating (live) code. Used below to
    // reject the old static code on events that opted into live passes.
    let liveCode = false;
    // The entry, its event and its ticket came back in one read.
    const read = await entryRead;
    if (read?.thrown) throw read.thrown;
    const e = read?.entry ?? null;
    if (guestlist_entry_id) {
      if (!e) return json({ valid: false, error: 'Guest not found' });
      entry = e;
      gid = e.id;
      eid = e.event_id;
    } else {
      if (!qr_data) return json({ valid: false, error: 'No QR data provided' });
      if (!parsed || parsed.kind === 'invalid') return json({ valid: false, error: parsed?.error ?? 'Invalid QR code' });
      gid = parsed.gid;

      if (!e) return json({ valid: false, error: 'Guest not found' });
      if (parsed.kind === 'compact') {
        // The compact code has no event id: the entry gives the event.
        eid = e.event_id;
      } else {
        eid = parsed.eid;
        if (e.event_id !== eid) {
          return json({ valid: false, error: 'QR code is for a different event' });
        }
      }

      if (parsed.kind === 'live' || parsed.kind === 'compact') {
        // Rotating live code: the window must be current (bounds how long a
        // screenshot stays valid and absorbs clock skew), and the HMAC must
        // verify against the entry's server-only qr_secret. Both forms sign the
        // same message. The compact form carries the first COMPACT_SIG_CHARS
        // characters of the signature; the JSON form must carry all of it.
        if (Math.abs(parsed.window - liveQrWindow()) > LIVE_QR_TOL) {
          return json({ valid: false, expired: true, error: 'This pass has expired — ask the guest to refresh their code.' });
        }
        const full = await liveQrSig(e.qr_secret, eid, gid, parsed.window);
        const expected = parsed.kind === 'compact' ? full.slice(0, COMPACT_SIG_CHARS) : full;
        if (!sigEqual(expected, parsed.sig)) {
          return json({ valid: false, error: 'Invalid QR code. Possible forgery.' });
        }
        liveCode = true;
      } else {
        // Static single-use code.
        if (e.qr_secret !== parsed.sec) {
          return json({ valid: false, error: 'Invalid QR code. Possible forgery.' });
        }
      }
      entry = e;
    }

    // A pass for another event must not check in here, even when the caller also
    // runs that event. This runs before every write and returns no guest details,
    // because the caller has not been authorized for the pass's event yet.
    if (event_id && String(event_id).toLowerCase() !== String(eid).toLowerCase()) {
      return json({ valid: false, error: 'This pass is for a different event' });
    }

    // The event and the ticket the pass is for came with the entry.
    const event = read?.event ?? null;
    const ticket = read?.ticket ?? null;

    // A live-QR event rejects the static code: otherwise a guest could screenshot
    // their static pass and pass it on, which is exactly what live passes prevent.
    // (The name-based staff check-in path, guestlist_entry_id, is unaffected.)
    if (event?.live_qr && !guestlist_entry_id && !liveCode) {
      return json({ valid: false, error: 'This event uses live passes — open the pass in the app for a fresh code.' });
    }

    // Authorization: host, accepted co-host, or registered staff. A door link
    // is already authorized for its event, and the cross-check above made sure
    // this pass is for that event, so the account checks are skipped.
    let isStaff = !!door && !!event && event.id === door.event_id;
    if (!isStaff && door) return json({ valid: false, error: 'Not authorized for this event' }, 403);
    if (!isStaff) isStaff = !!event && event.host_id === user.id;
    if (!isStaff && event) {
      // Co-host, door staff, or (business-account events) the owner or an
      // accepted co-manager. Any one is enough. The four reads are independent,
      // so they go together: one round trip instead of up to four in a row.
      const who = `user_id.eq.${user.id},email.eq.${user.email}`;
      const [coHost, staff, biz, member] = await Promise.all([
        svc.from('event_co_hosts')
          .select('id', { count: 'exact', head: true })
          .eq('event_id', eid).eq('status', 'accepted')
          .or(who),
        svc.from('event_staff')
          .select('id', { count: 'exact', head: true })
          .eq('event_id', eid)
          .or(who),
        event.business_id
          ? svc.from('business_accounts').select('owner_id').eq('id', event.business_id).maybeSingle()
          : Promise.resolve({ data: null }),
        event.business_id
          ? svc.from('business_members')
            .select('id', { count: 'exact', head: true })
            .eq('business_id', event.business_id).eq('status', 'accepted')
            .or(who)
          : Promise.resolve({ count: 0 }),
      ]);
      isStaff = (coHost.count ?? 0) > 0
        || (staff.count ?? 0) > 0
        || (!!biz.data && biz.data.owner_id === user.id)
        || (member.count ?? 0) > 0;
    }
    if (!isStaff) return json({ valid: false, error: 'Not authorized for this event' }, 403);

    // "Last used" for the host's list of links: written after the answer goes
    // back, so the door never waits for it (at most one write a minute).
    if (door) afterAnswer(touchDoorLink(svc, door));

    // What the door sees about the pass, in every answer below that names the
    // guest. A link holder gets the ticket only (it is public on the event
    // page), never how the guest got on the list or their Instagram.
    const details = {
      entry_id: entry.id,
      ticket_name: ticket?.name ?? null,
      ticket_note: ticket?.description ?? null,
      ...(door ? {} : {
        entry_source: entry.order_id ? 'bought' : (entry.source === 'request' ? 'request' : 'added'),
        guest_instagram: entry.guest_instagram || null,
      }),
    };

    // Undo a check-in (door mis-tap). Guarded so it only reverts a checked-in row.
    if (action === 'uncheck') {
      let undo = svc.from('guestlist_entries').update({
        status: 'approved', checked_in_at: null, checked_in_by: null,
      }).eq('id', gid).eq('status', 'checked_in');
      // A link undoes only its own check-ins (the stamp is cleared by the
      // guestlist_clear_door_link trigger when the status changes).
      if (door) undo = undo.eq('checked_in_via_link', door.id);
      const { data: reverted } = await undo.select('id');
      if (!reverted?.length) {
        if (door && entry.status === 'checked_in') {
          return json({ valid: false, error: 'This guest was not checked in on this scanner link' });
        }
        return json({ valid: false, error: 'Guest is not checked in' });
      }
      return json({ valid: true, checked_in: false, unchecked: true, guest_name: entry.guest_name, event_name: event?.title, entry_id: entry.id });
    }

    // The answer for a ticket that is already checked in. The last three
    // fields are for a scanner whose own check-in request got no answer (the
    // check-in was recorded, the answer was lost): it taps again, gets this,
    // and must tell its own check-in of a moment ago from a ticket that
    // somebody else used (src/lib/scanRequest.js). Scanners that do not know
    // the fields ignore them.
    // deno-lint-ignore no-explicit-any
    const alreadyUsed = (row: any) => {
      const scannedAt = row.checked_in_at
        ? new Date(row.checked_in_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: eventZone(event) })
        : 'previously';
      const at = row.checked_in_at ? Date.parse(row.checked_in_at) : NaN;
      return json({
        valid: false,
        already_used: true,
        error: 'This ticket has already been used',
        message: `Already checked in at ${scannedAt}`,
        guest_name: entry.guest_name,
        event_name: event?.title,
        status: 'checked_in',
        checked_in_at: row.checked_in_at,
        checked_in_at_display: scannedAt,
        ...details,
        // The plus-one too: when this phone's own check-in got no answer, the
        // speed scanner shows this answer as the green, and the door must see the +1.
        plus_one: !!(entry.plus_one && event?.plus_one_allowed),
        plus_one_name: entry.plus_one && event?.plus_one_allowed ? entry.plus_one_name : null,
        // Made by this same account, or through this same scanner link.
        checked_in_by_caller: door
          ? row.checked_in_via_link === door.id
          : (!!row.checked_in_by && row.checked_in_by === user.id),
        // Age by this server's clock, so the scanner needs no clock of its own.
        checked_in_ms_ago: Number.isFinite(at) ? Math.max(0, Date.now() - at) : null,
      });
    };

    // Single-use: already-scanned tickets can't be reused.
    if (entry.status === 'checked_in') return alreadyUsed(entry);

    if (!['approved', 'invited'].includes(entry.status)) {
      return json({
        valid: false,
        error: `Guest status: ${entry.status}`,
        guest_name: entry.guest_name,
        event_name: event?.title,
        status: entry.status,
        ...details,
      });
    }

    // A plus-one only counts if the host enabled plus-ones for this event, so
    // a guest cannot make the door admit an extra person by flagging their own
    // entry. (The trigger also blocks guests writing the field at all.)
    const showPlusOne = !!(entry.plus_one && event?.plus_one_allowed);

    if (action === 'check_in') {
      // Atomic: only flips if the status is still valid (double-scan race safe).
      const { data: updated } = await svc.from('guestlist_entries').update({
        status: 'checked_in',
        checked_in_at: new Date().toISOString(),
        // A link check-in has no account: it is recorded against the link.
        ...(door ? { checked_in_by: null, checked_in_via_link: door.id } : { checked_in_by: user.id }),
      }).eq('id', gid).in('status', ['approved', 'invited']).select('id');
      if (!updated?.length) {
        // Another request checked it in between the read above and this write.
        const { data: current } = await svc.from('guestlist_entries')
          .select('status, checked_in_at, checked_in_by, checked_in_via_link').eq('id', gid).maybeSingle();
        if (current?.status === 'checked_in') return alreadyUsed(current);
        return json({ valid: false, already_used: true, error: 'This ticket has already been used' });
      }
      return json({
        valid: true,
        checked_in: true,
        guest_name: entry.guest_name,
        event_name: event?.title,
        // Only surface a plus-one the host actually allowed for this event.
        plus_one: showPlusOne,
        plus_one_name: showPlusOne ? entry.plus_one_name : null,
        ...details,
      });
    }

    return json({
      valid: true,
      checked_in: false,
      guest_name: entry.guest_name,
      // A link holder sees the name only.
      ...(door ? {} : { guest_email: entry.guest_email }),
      event_name: event?.title,
      status: entry.status,
      plus_one: showPlusOne,
      plus_one_name: showPlusOne ? entry.plus_one_name : null,
      // entry_id (in details) lets a scanner match this pass with a later
      // answer about the same entry (a live pass shows a different code each time).
      ...details,
    });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});

// The entry with its event and the ticket it is for, in one read. The ticket
// is the tier of the entry's paid order, or null for an entry with no order
// (guest-list requests, invites, manual adds); a transferred ticket keeps its
// order_id. Embeds name their column (event_id, order_id, tier_id) because
// guestlist_entries and ticket_orders are linked both ways. Never rejects: a
// failure comes back as `thrown` and is raised once the caller is known.
// deno-lint-ignore no-explicit-any
async function readEntry(svc: any, id: string): Promise<{ entry: any; event: any; ticket: { name: string; description: string | null } | null; thrown?: unknown } | null> {
  try {
    const { data, error } = await svc.from('guestlist_entries')
      .select('*, entry_event:event_id(*), entry_order:order_id(order_tier:tier_id(name, description))')
      .eq('id', id).maybeSingle();
    if (error || !data) return { entry: null, event: null, ticket: null };
    const { entry_event, entry_order, ...entry } = data;
    const tier = entry_order?.order_tier ?? null;
    return {
      entry,
      event: entry_event ?? null,
      ticket: tier ? { name: tier.name, description: tier.description ?? null } : null,
    };
  } catch (thrown) {
    return { entry: null, event: null, ticket: null, thrown };
  }
}

// Work that should finish but must not hold up the answer.
function afterAnswer(work: Promise<unknown>): void {
  const done = work.catch((e) => console.log('validateQR after-answer work failed:', e instanceof Error ? e.message : String(e)));
  // deno-lint-ignore no-explicit-any
  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(done);
}
