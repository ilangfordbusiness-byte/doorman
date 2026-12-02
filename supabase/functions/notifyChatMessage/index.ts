// Emails all live guests when the HOST posts in the event chat. Triggered by a
// database webhook (pg_net) on event_messages INSERT; guarded by
// AUTOMATION_SECRET. verify_jwt=false — the secret header is the auth.
import { hasAutomationSecret, json, selectAll, serviceClient } from '../_shared/db.ts';
import { sameEmail } from '../_shared/owner.ts';
import { appOrigin, brandedEmail, emailCard, escapeHtml, sendBulkEmails } from '../_shared/email.ts';
import { notifyGuestsPush } from '../_shared/push.ts';

type Guest = { guest_email: string | null; guest_name: string | null; guest_user_id: string | null };

Deno.serve(async (req) => {
  try {
    if (!hasAutomationSecret(req)) return json({ error: 'Unauthorized' }, 401);
    const body = await req.json().catch(() => ({}));
    const record = body.record ?? {};
    if (!record.id || !record.event_id) return json({ ok: true, skipped: 'incomplete payload' });

    const svc = serviceClient();
    // Re-fetch so we act only on a real row.
    const { data: message } = await svc.from('event_messages').select('*')
      .eq('id', record.id).maybeSingle();
    if (!message) return json({ ok: true, skipped: 'message not found' });

    const { data: event } = await svc.from('events').select('*')
      .eq('id', message.event_id).single();
    if (!event) return json({ ok: true, skipped: 'event not found' });

    // Only host messages notify guests.
    if (message.sender_id !== event.host_id) {
      return json({ ok: true, skipped: 'sender is not the host' });
    }

    // Replay guard: only messages from the last 2 minutes.
    const createdMs = message.created_at ? new Date(message.created_at).getTime() : 0;
    if (createdMs && Date.now() - createdMs > 120000) {
      return json({ ok: true, skipped: 'stale message' });
    }

    const { data: host } = await svc.from('profiles').select('full_name, email')
      .eq('id', event.host_id).single();

    const guests = await selectAll<Guest>((from, to) => svc.from('guestlist_entries')
      .select('guest_email, guest_name, guest_user_id')
      .eq('event_id', message.event_id)
      .in('status', ['approved', 'invited', 'checked_in'])
      .order('id').range(from, to));
    const targets = guests.filter((g) =>
      g.guest_user_id !== message.sender_id && !sameEmail(g.guest_email, host?.email)
    );
    if (!targets.length) return json({ ok: true, skipped: 'no guests' });

    const eventUrl = `${appOrigin()}/event/${event.id}`;
    // Business-hosted events notify as the business, not the owner.
    let senderName = host?.full_name || 'The host';
    if (event.business_id) {
      const { data: biz } = await svc.from('business_accounts')
        .select('business_name').eq('id', event.business_id).maybeSingle();
      if (biz?.business_name) senderName = biz.business_name;
    }
    const { sent } = await sendBulkEmails(targets.map((guest) => ({
      to: guest.guest_email,
      subject: `New message from ${senderName} – ${event.title}`,
      html: brandedEmail({
        kicker: 'Event Chat',
        title: event.title,
        subtitle: guest.guest_name ? `Hi ${guest.guest_name},` : undefined,
        bodyHtml: emailCard(
          `Message from ${senderName}`,
          `<p style="margin:0;font-size:15px;color:#e8e8f0;line-height:1.6;border-left:3px solid #7c3aed;padding-left:14px;text-align:left;">${escapeHtml(message.text || '')}</p>`,
        ),
        buttons: [{ label: 'View Event Chat', href: eventUrl }],
      }),
    })));

    const push = await notifyGuestsPush(svc, targets, {
      title: event.title,
      body: `${senderName}: ${message.text || ''}`,
      url: `/event/${event.id}`,
      threadId: event.id,
    }, [message.sender_id]);
    return json({ ok: true, notified: sent, pushed: push.sent });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
