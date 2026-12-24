# CLAUDE.md — DoorMan

Orientation for AI agents working in this repository. Read this file first,
then the coding standards, before touching any code.

> **Required reading for every agent:** `docs/STANDARDS.md` is the source of
> truth for where code goes, security rules, data conventions, and testing
> expectations. It is imported below so it is always in context. Nothing in
> this file overrides it. If this file and the standards ever disagree, the
> standards win — fix this file.
>
> @docs/STANDARDS.md

## What DoorMan is

DoorMan is an events app for hosts, guests, promoters, and door staff:

- **Hosts** create events (personal or under a business account), manage
  guestlists, invite co-hosts, sell tickets, and see analytics.
- **Guests** discover events, request or accept invites, buy tickets, hold a
  QR guest pass, transfer tickets, chat in the event, and see who is going.
- **Promoters** get a referral code per event and earn commissions on sales.
- **Door staff** scan QR passes with the doorman scanner to check guests in.
  A host can also give someone a **scanner link** for one event: it opens the
  scanner in a phone browser with no account.
- **Admins** (super-admin only) manage users and events and can impersonate.

Money flows through Stripe Connect. Ticket prices are stored in integer minor
units (pence). Events are priced in GBP, EUR, USD or AED.

The platform fee is a percent of the ticket price plus a fixed part per paid
ticket. It is not a constant in the code:

- The default is in `public.app_config`: 4% + 45p / 45c / 45¢ / 2.00 AED
  (migration `20261223120000`; it was 2.4% before, and every event that existed
  and was not over then was pinned to 2.4% as its own fee). An admin edits it on the Admin page (Events > Platform fee).
- An event can have its own fee in `events.fee_percent` and
  `events.fee_fixed_minor` (null = use the default; the two are independent).
  Only an admin can set it, through the `adminEvents` edge function. Hosts can
  read their fee but have no way to change it.
- Percent is a percentage number (2.4 = 2.4%, at most 2 decimals, 0 to 20).
  The fixed part is integer minor units (0 to 500, or 0 to 2000 for AED).
- The server resolves the fee in `supabase/functions/_shared/fees.ts`
  (`loadEventFee`) and that value alone decides the charge. The web app shows
  the same maths through `useEventFee` / `effectiveFee` (`src/lib/fees.js`).
- An order keeps the fee it was created with (`ticket_orders.platform_fee_minor`).
  Nothing recomputes it.

The fee is either absorbed by the host or passed on to the buyer per event
(`fee_mode`).

## Architecture in one line

React/Vite single-page app on Vercel, talking directly to Supabase (Postgres
with row-level security, edge functions in TypeScript/Deno, Auth, Storage,
Realtime, pg_cron). **There is no app server** by design. The database and edge
functions are the backend.

Every page reaches data through one file, `src/api/data.js`. That is the single
choke point and the planned migration seam if a real server is ever needed.

## Repository layout

```text
src/
  api/
    client.js        Supabase client (falls back to the local stack with no .env)
    data.js          THE data layer: entities CRUD, auth.me, functions.invoke,
                     uploads, admin. Maps legacy field names <-> DB columns.
  pages/             One React component per route (see routes below)
    business/        Business-account pages (create event, past events, edit)
  components/        Feature components (EventCard, GuestCard, EventChat, ...)
    ui/              shadcn/ui primitives (generated; do not hand-edit casually)
    business/, checkout/, home/, profile/   Feature-grouped components
  hooks/             React hooks (useCurrentUser, useNotifications, useStripeStatus,
                     useDeepLinks for iOS URL handling, ...)
  lib/               AuthContext, fees (fee maths and feeLabel; the fee itself
                     comes from hooks/useEventFee), phone normalization, impersonation,
                     promoter ref capture, react-query client, cn() helper
    native.js        THE Capacitor choke point: the only file importing @capacitor/*
                     (isNative, in-app browser, deep-link listeners, Apple sign-in,
                     splash/status bar). Every export is a no-op or web fallback.
    appUrl.js        getLinkDomain/appBaseUrl/toAppPath: URLs that must never be
                     capacitor://localhost (auth emails, Stripe returns, share links)
    shortLinks.js    THE link-form choice: eventShareUrl / promoterShareUrl give
                     /e/<slug>[/<promoter name>] when the names are set, else the long
                     /event/<id>[?ref=<code>] link; also name validation and the
                     short-to-long redirect target. No imports (unit-tested as is).
    doorLinkCapture.js  First import of main.jsx, imports nothing: moves a door
                     scanner link's token from the URL fragment (/scan#token) to
                     localStorage before any other module can read the URL
    startup.js       When the app opens with a saved session, starts the page's
                     code and data (notifications, the page's main query) at the
                     same time as the profile load, not after it; warms the main
                     tabs' code once signed in. Uses the query objects the hooks
                     export (notificationsQuery, discoverFeedQuery, ...), so the
                     page finds the data in the cache
    avatarLook.js    The initials avatar (no photo): two letters in one of 8 DoorMan
                     colourways and 4 styles. `profiles.avatar_look` holds a person's
                     pick ("<colourway>:<style>", the DB checks the list; keep the two in
                     step); without one the look comes from their name. Avatar.jsx
                     reads picks by email through profilePictureStore, only when the
                     initials show. Businesses keep one letter. No imports (unit-tested).
    money.js         Price formatting for every page. Keep it free of the phone
                     library (~37 KB gzipped); the host's default currency, which
                     reads their phone's country, is in hostCurrency.js
  utils/index.ts     createPageUrl helper
  App.jsx            Router, auth gate, lazy-loaded routes
  main.jsx           Entry point

capacitor.config.ts  iOS shell config (bundle id com.thedoorman.app, webDir dist)
ios/                 Generated Xcode project (SPM plugins). Commit it; build output,
                     copied web assets and generated configs are gitignored.

supabase/
  migrations/        Ordered SQL migrations: schema, RLS, RPCs, storage,
                     automation (pg_cron), and every feature change since.
                     Never edit an applied migration; add a new one.
  functions/         Edge functions, one directory each (Deno, TypeScript)
    _shared/         db.ts (service client, getCaller, json, preflight),
                     email.ts (Resend), tickets.ts (pricing, QR, ticket email),
                     fees.ts (the platform fee: default from app_config, per-event
                     override, computeFeeMinor; mirrored by src/lib/fees.js),
                     qrCode.ts (parses the three pass formats validateQR reads:
                     static, live JSON, compact live `DM3.`; keep in step with
                     src/lib/liveQr.js, which builds the live codes),
                     connect.ts (payout-account resolution),
                     meta.ts (Meta Conversions API for organiser ad tracking),
                     owner.ts (ownsEntry/sameEmail: "is this my ticket" checks
                     by user id or email ignoring case; never phone),
                     doorLink.ts (door scanner links: token format, the rule for
                     when a link works, resolveDoorLink; used by doorLinks and
                     validateQR),
                     doorRate.ts (rate limit for requests that come with a
                     scanner link: the two limits and the one SQL call that
                     counts; signed-in callers never go through it),
                     eventTime.ts (event wall-clock helpers in the event's zone),
                     push.ts (APNs sender and fan-out: sendPushToUsers sends to
                     users' devices and removes dead tokens),
                     pushAudience.ts (who gets a push about one event: users with
                     a device and no guest-list entry for it; one SQL query,
                     `push_users_without_entry`),
                     eventPushCopy.ts (the words of the new-event push),
                     approvedPushCopy.ts (the words of the approval push),
                     tierPushCopy.ts (the words of the new-tier push, and the
                     price a buyer pays per `fee_mode`)
  tests/             SQL test suites: rls_test, dashboard_test, storage_test
  templates/         Branded auth emails (confirmation, recovery, email change);
                     links go to /confirm-email (sign-up, email change) or
                     /auth/confirm (recovery) on our domain, never *.supabase.co;
                     they carry the Gmail dark mode treatment in the file
                     (scripts/treat-auth-templates.mjs), never a color-scheme tag
  config.toml        Local stack config; verify_jwt=false list for machine-invoked functions

scripts/push-auth-templates.mjs   Push supabase/templates to a hosted project
scripts/treat-auth-templates.mjs  Give supabase/templates the Gmail dark mode treatment

docs/STANDARDS.md    Coding standards (required reading)
README.md            Quick start
DEPLOYMENT.md        Production runbook (gitignored, local-only)
dev.sh               One-command local stack
```

### Routes (from `src/App.jsx`)

| Path | Page | Who |
| --- | --- | --- |
| `/` | Home | everyone |
| `/create-event`, `/event/:id/edit` | CreateEvent, EditEvent | host |
| `/event/:id` | EventDetails | guests, host |
| `/e/:slug`, `/e/:slug/:name` | ShortLink (short event link and short promoter link; resolves through `resolve_short_link`, then replaces itself with `/event/:id[?ref=<tracking_code>]`) | everyone, no session needed |
| `/event/:id/guestlist` | GuestlistManagement | host, co-hosts |
| `/event/:id/checkout` | TicketCheckout | buyer |
| `/event/:id/analytics` | EventAnalytics | host |
| `/event/:id/promoters`, `/promoter/:code` | PromoterPanel, PromoterDashboard | host, promoter |
| `/host`, `/guest`, `/staff` | HostHub, GuestHub, StaffHub | role hubs |
| `/friends`, `/profile` | Friends, Profile | everyone |
| `/u/:id` | PublicProfile (the profile's share link: name, photo, socials, city and counts from `get_public_profile`, never email or phone; add-friend when signed in) | everyone, no session needed |
| `/invite/:code` | InvitePage | invitee |
| `/g/:token` | GuestlistRequest (guestlist link: password, account, request; `/g/*` is not a universal link, so it opens in the browser) | everyone; asking needs an account, made on the page |
| `/pass/:id` | GuestPass (QR) | guest |
| `/scanner` | DoormanScanner (Speed mode, the default: a scan checks the guest in and the camera never stops, with Undo; Detail mode: look at the pass, then tap Check In; the choice is kept on the phone) | host, co-host, staff |
| `/scan` | DoorLinkScanner (DoormanScanner in link mode: scan and check in for one event, nothing else; the token is in the URL fragment only, `/scan#<token>`) | anyone who holds a door scanner link; no session needed |
| `/business/*` | Business account pages | business owners and team members |
| `/business/:id/invite` | BusinessInvite (accept/decline a team invite) | invitee |
| `/admin` | Admin | super-admin |
| `/door-lists`, `/door-lists/:id` | DoorLists, DoorListCheckIn (Partiful CSV check-in lists) | allow-listed owner (`src/lib/featureAccess.js`) and people they invite |
| `/privacy`, `/reset-password`, `/auth/confirm`, `/confirm-email`, `/unsubscribe` | public pages (auth email links land on `/confirm-email` or `/auth/confirm`, one page; the iOS app claims only `/auth/confirm`, so sign-up links always open the current web code; email footers link to `/unsubscribe`) | no session needed |

### Edge functions

Money and side effects live here: `createTicketCheckout`, `ticketWebhook`
(Stripe, exactly-once fulfilment), `refundTicket`, `stripeConnect`,
`payPromoterCommissions`, ticket transfers (`initiateTicketTransfer`,
`acceptTicketTransfer`), `validateQR` (door check-in; a caller is a signed-in
staff member, or a door scanner link in the `x-door-link` header; every answer
about a pass has `entry_id` and the ticket, `ticket_name` / `ticket_note`, and
for signed-in staff also `entry_source` and `guest_instagram`), `doorLinks`
(door scanner links: `create` / `list` / `revoke` for the event's managers,
`info` for the link holder; `info` and link scans are rate limited and answer
HTTP 429 over the limit), `sendTicketEmail`,
notifications (`notifyEventCreated`, `notifyEventUpdate`, `notifyChatMessage`,
`sendEventReminders`, `sendNewEventsDigest` weekly on Thursdays),
`notifyEventLive` (the new-event push: one push to every device when an
event goes live; called by database triggers, see below),
`notifyTierOpen` (the new-tier push: one push to people with no ticket when
new tickets of a live event go on sale; called by a cron sweep, see below),
`notifyGuestApproved` (the "you're on the list" push; called by a database
trigger, see below),
`announcePush` (one-off push to every device, run by hand; dry run unless
the body carries `confirm: "send"`; with `event_id` it leaves out people who
have a place on that event),
`announceEmail` (one-off email about one event to every account, run by hand
with `AUTOMATION_SECRET`; dry run unless `confirm: "send"`, which returns the
HTML; `only_email` sends a test; `bulk`, so unsubscribes are skipped; leaves
out banned accounts and people with a place on the event; shows the cheapest
ticket on sale at its listed price, without the booking fee),
`unsubscribeEmail` (email opt-out, HMAC-token auth),
`autoCheckoutGuests` (cron), `acceptCoHost`, business team invites
(`inviteBusinessMember` emails the invite, owner-only; `acceptBusinessMember`),
`validatePromoCode`,
`walletPass` (signed Apple Wallet `.pkpass` for the caller's own static-QR ticket;
`_shared/pkpass.ts` does the zip, manifest and PKCS#7 signature),
`sendGuestInvite` (emails guests a manager added their invite with a link to
their pass; managers only, one email per entry through
`guestlist_entries.invite_emailed_at`, sent as `bulk`, 1000 per host in 24
hours; limits and words in `_shared/guestInvite.ts`),
`remindGuestDetails` (the "Email a reminder" button in the guestlist link sheet:
emails link guests whose account has no phone or Instagram, at most once a day
for one event through `guestlist_entries.details_emailed_at`; managers only, the
server picks the people; words in `_shared/detailsReminder.ts`),
`manageTicketCatalog`, `deleteAccount`, door lists (`inviteDoorListMember`,
owner-only: adds someone to a door list by email and emails them the link),
and admin (`adminUsers`, `adminEvents`; `adminEvents` is also the only writer
of the platform fee: `set_default_fee`, `set_fee`, `list_custom_fees`;
`adminLive` is the Admin > Live tab, read-only: `events` for the picker and
`snapshot`, which is the service-role-only SQL function `admin_live_event`
(door, names, scanners, sales, database health, migration `20261230120000`)
plus the server's CPU and memory from the project's metrics endpoint,
`_shared/liveMetrics.ts`).

Webhook and cron functions are `verify_jwt = false` and authenticate with the
Stripe signature or the `AUTOMATION_SECRET` header instead of a user JWT.
`unsubscribeEmail` is also `verify_jwt = false`: the signed token in the email
link is its authentication, so it works for guests with no account.
`walletPass` is also `verify_jwt = false`: its POST checks the user JWT itself
(`getVerifiedCaller` in `_shared/db.ts`, never the decode-only `getCaller`), and
its GET is a short-lived HMAC-signed link, because iOS Safari only adds a pass
from a real HTTPS navigation, which carries no Authorization header.

Door scanner links (`event_door_links`, service-role only): the token in
`/scan#<token>` is the permission, so there is no account, no anonymous sign-in
and no profile. A link is for one event, can be revoked, and stops 12 hours
after the event ends (`_shared/doorLink.ts`). In `validateQR` a request with the
`x-door-link` header is judged by the link alone (a session on the same request
is ignored): passes of that event only, no name-based check-in, no guest email,
and it can undo only its own check-ins. Such a check-in sets
`guestlist_entries.checked_in_via_link` and leaves `checked_in_by` null.
`doorLinks` and `validateQR` keep `verify_jwt = true`: signed out, supabase-js
sends the anon key as the bearer, which the gateway accepts. `/scan` is not in
the universal-link list on purpose, so the link always opens in the browser.
Requests that come with a link are rate limited (`_shared/doorRate.ts`, SQL
function `door_link_rate_gate`, table `door_rate_counters`): 300 a minute for
one link, and 20 a minute for one address that sends tokens that are not a
link's token. Over the limit the answer is HTTP 429 with `rate_limited: true`.
A wrong token never blocks a right one, and signed-in staff are not counted.
The `/scan` page has four plain screens with no camera: the link is incomplete
(no token, or one that lost characters), does not work (a whole token that is
not a link), has been turned off (revoked, event over or cancelled, also in
the middle of scanning), and too many attempts.

Guestlist links (`event_guestlist_links`, migration `20261225120000`): a manager
makes links on the guestlist page (RLS, no edge function), each with an optional
password (a word or digits, case ignored), name, limit and closing time. The
guest page (`/g/<token>`): password, then make an account or sign in on the same
page, then the request goes to the host by itself. What the guest wants to send
waits in localStorage meanwhile, because Google, the confirmation email and the
switch to the signed-in routes all leave the page. A new account gives the same
details as the normal sign-up (first and last name, email, password, phone and
Instagram); an account with any of them missing, such as a new Google one, gets
the `ProfileSetupFlow` screens before the request goes. The optional picture
step comes after the request is sent. A guest who asked without them (before
they were required) adds them to open the pass: `GuestPass` checks a place that
came from a request (`source = 'request'`, no order), never a bought ticket. The
trigger `on_profile_details_set` (migration `20261227120000`) then fills the gaps
in the copy the host sees. `request_guestlist_spot`
needs an account and uses its name, email and Instagram. A link never lets
anyone in: the host approves, one by one or with "Approve all". Each approved
guest gets their ticket by email (see "Approval push" below), and the same link
shows the answer and opens the pass.
`get_guestlist_link` says whether a password is needed, never what it is. Limits,
in SQL (`guestlist_link_tries`): 10 wrong passwords per caller in 15 minutes, 200
per link in an hour.

Every outgoing email gets the Gmail dark mode treatment in `_shared/gmailDark.ts`
(called from `withFooter`): Gmail-only gradient pins for the dark backgrounds,
Gmail-only blend spans around the white main text (`#ffffff`, `#e8e8f0`), and
mid-tone colours for secondary text in every mail app. Write templates with the
plain DoorMan colours; do not add a `color-scheme` meta tag (Gmail then draws a
white card around the email). Event detail rows use `detailRows` with the labels
in `DETAIL_LABELS` (`_shared/email.ts`), so every email spells them the same.

Shared profiles (`/u/<id>`, migration `20261218120000`): the profile page's
share button links here. `get_public_profile` (security definer, granted to
`anon`) returns only the name, photo, Instagram, Snapchat, city, join date and
three counts: nights out (check-ins), friends (accepted, deleted accounts left
out) and hosted (personal events, published or completed). It returns null for
an unknown, nameless, banned or deleted account and between two people in a
block. The profile page counts the same way, so both show the same numbers.
Link-preview bots get the card from `api/og.js` (type `profile`). `/u/*` is not
in the apple-app-site-association file, so the link opens in the browser.

New-event push (`notifyEventLive`, migration `20261213120000`): an event "goes
live" the first time it is on Discover, which is `status = 'published'`, and
`is_public` or `discoverable`, and a date of today or later on the event's own
clock (SQL function `event_is_live`). That can be the insert, a draft being
published, or a published private event made public. The triggers
`events_live_push_insert` / `events_live_push_update` call the function through
pg_net with `AUTOMATION_SECRET` (`verify_jwt = false`), so no client code is
involved and a push can never fail or slow the host's save. The database
decides: `claim_event_live_push` gives each event one row in
`event_live_pushes` (service-role only) for its whole life, so an edit, a retry
or a second call sends nothing, and it holds the cap of 2 pushes per host and
per business account in 24 hours (an event over the cap is recorded as
`capped` and never pushes). The claim comes before the send: a failed send is
not tried again. The push is not sent to the host, to anyone who already has a
guest-list entry for the event (`_shared/pushAudience.ts`), to banned accounts
or to people in a block with the host. The title is the event name, the body
is the date, time and venue, and the tap opens `/event/<id>`.
`notifyEventCreated` is unchanged: it only emails the host. End-to-end check
against a local stack: `node scripts/check-new-event-push.mjs`.

New-tier push (`notifyTierOpen`, migration `20261214120000`): a tier "opens" the
first time the public can buy it: open, `release_at` not in the future, a free
seat (SQL function `tier_is_on_sale`, the rule of `reserve_tier_seats` and
checkout), and paid and not a door tier (`tier_is_public_sale`). There are no
tier triggers, because `release_at` passing writes nothing. The pg_cron job
`sweep-tier-open-pushes` runs `sweep_tier_open_pushes()` each minute; it finds
the tiers on public sale that have no row in `tier_open_pushes` (service-role
only) and gives each its one decision, so every way a tier opens (added,
reopened, more tickets, release time, door tier made public) has the same code
and the push comes at most about a minute after. The row is the "exactly
once": edits, off/on flips and retries send nothing. Only events where
`event_is_live` is true are looked at; a tier of a private or draft event gets
no row. Launch rule: an event's launch is the time of its row in
`event_live_pushes`; a tier found on sale before that time + 10 minutes gets
`launch` and never pushes (the new-event push covers it), and tiers of a live
event with no launch row wait. Caps per event: 1 tier push in any 6 hours, 3 in
total; a tier over a cap gets `capped` and never pushes. Tiers of one event
found in the same sweep share one `batch_id`: one push. The sweep claims, then
calls `notifyTierOpen` through pg_net with the batch; `take_tier_open_push`
gives a batch out one time, and the function only sends: a failed send, or a
function that is down, loses that push and never makes it late or double. Sent
to users with a device and no held ticket for the event (entries `invited`,
`approved`, `checked_in` take a user out; `requested` and `waitlist` users get
it), less the host, banned accounts and blocks with the host. Title: the event
name. Body: `New tickets on sale: <tier> · £25`, or `New tickets on sale from
£25` for several tiers; the price is what the buyer pays (`fee_mode`, fee from
`loadEventFee`). The tap opens `/event/<id>`. End-to-end check against a local
stack: `node scripts/check-new-tier-push.mjs`.

Approval push (`notifyGuestApproved`, migration `20261226120000`): when the host
approves someone who asked (`requested`, `waitlist`, `denied` or `revoked` to
`approved`, no order, not by the guest themselves), that guest gets one push:
"You're on the list", which opens `/pass/<id>`. The statement trigger
`guestlist_entries_approved_push` makes one batch per statement, so "Approve all"
is one call per 100 guests. `guestlist_approval_pushes` (service-role only) has
one row per entry for its whole life, so approving again sends nothing, and
`take_guest_approval_push` gives a batch out one time, to the guests who are
still approved. Not sent for a night that is over (from noon of the next day).
The same call emails those guests their ticket (`_shared/guestTicketEmail.ts`:
QR code inside the email, Apple Wallet link, once per entry ever), after it
answers (`EdgeRuntime.waitUntil`), because pg_net does not wait long. A live-QR
event gets no ticket email. Removing a guest later sends nothing: the door
checks the entry's status on every scan, so the emailed code, a screenshot and
a Wallet pass stop working; approved again, the same code works and no second
email goes. Guests a manager adds (`invited`) get the invite email, not this
push.

Tier release rules (migration `20261222120000`): a host decides when each
tier goes on sale and what happens then, in the tier sheet of the edit page.
`ticket_tiers.opens_after_tier_id`: the tier waits (`sales_status = 'waiting'`,
never buyable) until that tier of the same event sells out; `release_at` with
it is the "or at a set time" fallback, alone it is the scheduled release.
`end_tier_ids`: tiers that become `closed` when this one opens. `sales_end_at`:
stops selling at that time (`reserve_tier_seats`, `tier_is_on_sale` and
checkout refuse it). `hide_until_open`: guests and anon cannot read the tier
(RLS) while it is waiting or scheduled; otherwise it shows as "Up next" with its
price. `open_ticket_tier` (service-role only) opens a tier exactly once
(`opened_at`) and runs its rules, and closes the sold-out tier it waited for so
adding tickets to it does not
reopen it. Three callers: the `ticket_tiers_open_next` trigger
(the sale that sells a tier out opens the next one in the same transaction),
the pg_cron job `open-due-ticket-tiers` each minute (`open_due_ticket_tiers`:
fallback and release times, end times), and `manageTicketCatalog` when a tier
should be on sale as soon as it is saved. The new-tier push follows on its own,
because it looks only at `sales_status = 'open'`.

Ticket payments (migrations `20261231120000`, `20261231130000`): `ticketWebhook` turns a paid
checkout into tickets with one SQL call, `fulfil_ticket_order` (service-role
only), which locks the order and, in one transaction, marks it paid, inserts one
entry per seat and updates the tier, promo and promoter counters. A duplicate
delivery waits on the lock and then finds the order paid. Only a session Stripe
calls paid (`payment_status` `paid` or `no_payment_required`) is fulfilled;
delayed payment methods (bank debits) keep their seats for 14 days
(`expires_at` moved on) and get their tickets on
`checkout.session.async_payment_succeeded`; `async_payment_failed` cancels
like `expired`. Both events must be on the Stripe webhook endpoint. A payment for an order that was already cancelled (hold expired)
is honoured: tickets are issued and the seats taken again if free; into a full
tier the tickets are still issued, the order records `oversold_qty` and the
webhook logs it. The ticket
email and the Meta purchase run after Stripe gets its answer
(`EdgeRuntime.waitUntil`). `createTicketCheckout` cancels the order (freeing its
seats) on any failure after the hold, calls Stripe with a 15 s timeout and an
`Idempotency-Key` of `checkout-<order id>`; unpaid holds are swept every
minute, five minutes after their deadline.
`payPromoterCommissions` reserves before it pays: `reserve_promoter_payout`
counts the commission as paid and creates the pending payout (with
`promoter_shares`) together, the transfer carries `transfer_group = <payout
id>`, a clear refusal (4xx with Stripe's error) is given back
(`release_promoter_payout`), and any other outcome stays pending until the next run asks Stripe for the transfer
group (`complete_promoter_payout` or release).

All outbound email goes through `sendEmail` in `_shared/email.ts`, which fills
the footer slot with a per-recipient unsubscribe link and, for `bulk` sends
(event updates, reminders, chat, digests), skips addresses in
`email_unsubscribes`. Transactional email (tickets, transfers) is never `bulk`.

## Working in this codebase

### Commands

```bash
npm install
./dev.sh            # Supabase stack + edge functions + Vite on http://localhost:5173
./dev.sh reset      # wipe and re-apply all migrations first
./dev.sh test       # reset DB and run the three SQL suites
npm run lint        # eslint (src/pages, src/components, excluding ui/ and lib/)
npm run test:unit   # node --test over tests/unit (live pass logic, door QR parser)
npm run typecheck   # tsc over jsconfig.json (checkJs)
npm run build       # production build
```

Requires Docker and the Supabase CLI. Local sign-in uses the dev password form
with `demo@doorman.dev` / `demopass123` (created by `dev.sh`). Local emails land
in Mailpit at http://127.0.0.1:54324.

### Supabase CLI and production migrations

- **CI uses Supabase CLI 3.5.0**, set one time as `SUPABASE_CLI_VERSION` in
  `.github/workflows/ci.yml`. Use the same version on your machine
  (`supabase --version`; `brew upgrade supabase/tap/supabase`). The CLI version
  sets the Postgres image and the default table privileges of `anon`, so a
  different local version can pass a SQL test that fails in CI, or the reverse.
- To change the version: get the release number from
  `gh api repos/supabase/cli/releases/latest --jq .tag_name`, set
  `SUPABASE_CLI_VERSION` (no `v`), update this section, and upgrade your local
  CLI to the same version in the same PR. Never go back to `latest`.
- SQL tests assert on results (the rows a role gets, `has_table_privilege`),
  not on whether a statement raises a privilege error. A new table's migration
  starts with `revoke all on <table> from anon, authenticated` and then grants
  only what is necessary, as the door-list and push-device migrations do.
- **Two things can apply migrations to production.** The CI `migrate` job
  (`supabase db push`, after the tests pass), and the Supabase GitHub
  integration (the "Supabase Preview" check; production branch `main`), which
  applies them about 30 seconds after each push to `main` and does not wait
  for the tests. Thus a red CI run does not mean a migration is not in
  production. Until the integration is switched off in the Supabase dashboard
  (Project Settings > Integrations > GitHub), treat a merge to `main` as an
  immediate production migration.
- If `app` or `db` fails on `main`, the `migrate` job fails with a summary of
  the migration files it did not apply. Use "Re-run failed jobs" for a
  failure that is not a real test failure; `migrate` then runs after the checks.

### Rules of thumb (details in the standards)

- **Pages never call Supabase directly.** Go through `api` from `src/api/data.js`.
  Do not import `supabase` from `client.js` outside `src/api` and `src/lib`.
- **Pages never import `@capacitor/*` directly.** Go through `src/lib/native.js`,
  which falls back to browser APIs on the web. Anything that leaves the app and
  comes back (auth emails, Stripe, OAuth) builds its URL with `appBaseUrl()`
  from `src/lib/appUrl.js`, never `window.location.origin`.
- **Business logic goes in edge functions.** SQL functions only for hot
  aggregation reads, atomic counters, or tiny privileged lookups.
- **Integrity lives in the database.** Constraints, unique indexes, RLS.
  UI state is never the enforcement.
- **Protected tables reject `select('*')`** because of column grants. Use
  explicit column lists.
- **Schema changes are new migration files** with the next timestamp in
  `supabase/migrations/`. Extend the SQL tests when adding policies or RPCs.
- **Money is integer minor units** everywhere except display.
- **An email sign-up owns nothing until its address is confirmed**, and the
  password set before the confirmation survives only for the browser that set
  it (`src/lib/signupBinding.js`, triggers on `auth.users` in
  `20261211120000_signup_email_ownership.sql`). Never link rows or copy
  sign-up details to an unconfirmed account, and never confirm an address
  through a path that skips those triggers.
- **Accounts are never deleted automatically.** There is no job that removes
  unconfirmed accounts (`20261215120000_no_account_purge.sql` removed the one
  that `20261211120000` added), by the owner's decision. Do not add one.
- **Phones are normalized** through `src/lib/phone.js` at the data-layer choke
  points. Matching elsewhere is exact string equality, so never bypass it.
- **A phone number never grants door-staff access.** `profiles.phone` is not
  verified (anyone can type any number). A door-staff row belongs to an
  account by user id or by email, never because two phone numbers are equal;
  `event_staff.phone` is a contact number. Door staff need an email (or the
  staff code). Do not add a phone match to any RLS policy, RPC, trigger or
  edge function. Known and accepted for now: an unclaimed *guest* entry added
  by phone is still linked to the account that sets that number
  (`link_rows_by_phone`), and the guest hub lists invites by phone. The
  proper fix is verified phone numbers, which is deferred.
- **The host decides who is on the guestlist.** A guest can change their own
  entry's status only from `invited` to `approved`, or join a free public event
  (`guard_guestlist_checkin`, `join_public_event`). Any new way in for guests
  creates a `requested` entry or goes through checkout.
- **Event and promoter links come from `src/lib/shortLinks.js`.** A promoter
  link is `/event/<id>?ref=<tracking_code>` (always valid) or, when the host set
  `events.slug` and `promoters.link_name`, `/e/<slug>/<link_name>`. The short
  form only redirects to the long one, so capture (`src/lib/promoterRef.js`) and
  checkout attribution have one code path. `/e/*` is not in the
  apple-app-site-association file: short links open in the browser, not the app.
- **New features use one field name end-to-end.** The legacy-name mapping in
  `data.js` exists for old pages only; do not grow it.

### Git workflow

- Branch from `main` with a `feat/`, `fix/`, `chore/`, `perf/`, or `docs/`
  prefix. Never push directly to `main`.
- Conventional-commit titles scoped by feature area, for example
  `feat(tickets): ...`, `fix(whos-going): ...`. Open a PR for every change.
- Migrations and the code that uses them ship in the same PR. The CI `migrate`
  job applies them to production after merge to `main` (see "Supabase CLI and
  production migrations" above for the second path); edge functions are
  still deployed by hand.
- UI changes get a real browser pass before merging. Passing the API layer does
  not prove buttons are wired to it.

### Testing expectations

- `./dev.sh test` must stay green.
- Edge functions are exercised against the local stack with curl or scripted
  calls. Webhooks are tested with a signed-payload simulation.
- Lint and typecheck clean before opening a PR.

## Related docs

- [`docs/STANDARDS.md`](docs/STANDARDS.md) — coding standards, required reading
- [`README.md`](README.md) — quick start
- `DEPLOYMENT.md` — production setup and env var reference (local-only, gitignored)
