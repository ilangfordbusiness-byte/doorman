// One-off announcement push to every signed-up device (for example "a new
// event is on sale"). Run by hand by the platform owner; there is no UI and no
// schedule. Guarded by AUTOMATION_SECRET. verify_jwt=false.
//
// A push cannot be recalled, so the default is a dry run that only counts.
// To send, the body must carry confirm: "send".
//
//   { title, body, url }                         dry run: counts, nothing sent
//   { ..., only_email: "a@b.c", confirm: "send" } test: that one user's devices
//   { ..., confirm: "send" }                     everyone with a device
//   { ..., event_id: "<id>" }                    ...less people with a place on
//                                                that event (invited, approved,
//                                                checked in): "buy tickets" is
//                                                not for people who have one
//
// Banned accounts are left out. People with no device (no iOS app, or
// notifications off) cannot be reached by push at all.
import { hasAutomationSecret, json, selectAll, serviceClient } from '../_shared/db.ts';
import { pushConfigured, sendPushToUsers } from '../_shared/push.ts';
import { usersWithoutEntry } from '../_shared/pushAudience.ts';

const TITLE_MAX = 60;
const BODY_MAX = 180;

Deno.serve(async (req) => {
  try {
    if (!hasAutomationSecret(req)) return json({ error: 'Unauthorized' }, 401);
    const input = await req.json().catch(() => null);
    if (!input || typeof input !== 'object') return json({ error: 'JSON body required' }, 400);

    const title = String(input.title ?? '').trim();
    const body = String(input.body ?? '').trim();
    const url = String(input.url ?? '').trim();
    const onlyEmail = String(input.only_email ?? '').trim().toLowerCase();
    const send = input.confirm === 'send';
    const eventId = String(input.event_id ?? '').trim();
    if (eventId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(eventId)) {
      return json({ error: 'event_id must be an event id' }, 400);
    }

    if (!title || title.length > TITLE_MAX) return json({ error: `title is required, at most ${TITLE_MAX} characters` }, 400);
    if (!body || body.length > BODY_MAX) return json({ error: `body is required, at most ${BODY_MAX} characters` }, 400);
    // The tap opens an in-app path; never an outside address.
    if (!/^\/[A-Za-z0-9/_\-?=&.%]*$/.test(url) || url.startsWith('//')) {
      return json({ error: 'url must be an in-app path such as /event/<id>' }, 400);
    }

    const svc = serviceClient();

    // Who has a device, minus banned accounts.
    const devices = await selectAll<{ user_id: string }>((from, to) =>
      svc.from('push_devices').select('user_id').order('token').range(from, to));
    let userIds = [...new Set(devices.map((d) => d.user_id))];
    const profiles: { id: string; email: string | null; banned_at: string | null }[] = [];
    for (let i = 0; i < userIds.length; i += 200) {
      const { data, error } = await svc.from('profiles')
        .select('id, email, banned_at').in('id', userIds.slice(i, i + 200));
      if (error) return json({ error: `profile lookup failed: ${error.message}` }, 500);
      profiles.push(...(data ?? []));
    }
    let allowed = profiles.filter((p) => !p.banned_at);
    let alreadyGoing = 0;
    if (eventId) {
      const without = new Set(await usersWithoutEntry(svc, eventId));
      alreadyGoing = allowed.filter((p) => !without.has(p.id)).length;
      allowed = allowed.filter((p) => without.has(p.id));
    }
    if (onlyEmail) allowed = allowed.filter((p) => String(p.email ?? '').toLowerCase() === onlyEmail);
    const allowedIds = new Set(allowed.map((p) => p.id));
    userIds = userIds.filter((id) => allowedIds.has(id));
    const deviceCount = devices.filter((d) => allowedIds.has(d.user_id)).length;

    const summary = {
      mode: send ? (onlyEmail ? 'test' : 'send') : 'dry_run',
      users: userIds.length,
      devices: deviceCount,
      ...(eventId ? { event_id: eventId, already_going: alreadyGoing } : {}),
      configured: pushConfigured(),
      message: { title, body, url },
    };
    if (!send) return json({ ok: true, ...summary });
    if (!userIds.length) return json({ ok: false, ...summary, error: 'no recipients' }, 400);

    const result = await sendPushToUsers(svc, userIds, {
      title, body, url,
      // Running the same announcement twice replaces the banner, not stacks it.
      collapseId: `announce:${url}`,
      ttlSeconds: 6 * 3600,
    });
    console.log(`announcePush ${summary.mode}: users=${userIds.length} ${JSON.stringify(result)}`);
    return json({ ok: !result.skipped, ...summary, result });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
