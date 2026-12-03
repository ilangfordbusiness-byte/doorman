# load tests

k6 scripts for one big live-QR event: 1,250 tickets, an on-sale rush, and a door with up to 50 scanners.

## what is here

- `seed.mjs`: creates and deletes the test data. it also makes the access tokens.
- `onsale.js`: scenario a, the on-sale rush.
- `door.js`: scenario b, the door in steady state.
- `lib/common.js`: shared k6 helpers.
- `out/`: the state file and results. it is gitignored. it contains access tokens and qr secrets.

## rules

- never run these scripts against production. each script stops if `SUPABASE_URL` contains `egxopdlzcxapfpjwfyki`.
- use a throwaway project. the seed writes 1,301 users and one event.
- do not set `RESEND_API_KEY` or any `APNS_*` secret on the target. the app must not send mail or push to test users.
- give keys in env vars only. do not write a key into a file in this repo.
- numbers from the local stack prove that the scripts are correct. they are not capacity numbers.

## env vars

- `SUPABASE_URL`: the target, for example `https://<ref>.supabase.co`.
- `ANON_KEY`: the anon key of the target.
- `SERVICE_ROLE_KEY`: for `seed.mjs`, and for `onsale.js` with `MODE=db`. nothing else uses it.
- `JWT_SECRET`: optional, for `seed.mjs tokens`. the legacy jwt secret of the target.
- `CONFIRM_TARGET`: the project ref. `seed.mjs` needs it for a hosted target.
- `HOST_STRIPE_ACCOUNT_ID`: optional, for `seed.mjs seed`. see "stripe" below.
- `STATE_FILE`: optional. the default is `loadtest/capacity/out/state.json`.

## seed

```bash
export SUPABASE_URL=... ANON_KEY=... SERVICE_ROLE_KEY=... CONFIRM_TARGET=<ref>
node loadtest/capacity/seed.mjs seed       # USERS=1300 TICKETS=1250 GUESTS=1250 are the defaults
node loadtest/capacity/seed.mjs tokens     # run again when the tokens expire
```

- users are `loadtest+N@loadtest.invalid`. `loadtest+0` is the host.
- users 1 to `GUESTS` get an approved guestlist entry. set `GUESTS=0` for no entries.
- the users after `GUESTS` are door staff of the event. the default gives 50 staff.
- the event is published and has `live_qr = true`. it has one tier, `General`, with `TICKETS` seats at 10.00 GBP.
- `tokens` with `JWT_SECRET` signs the tokens on your machine. this adds no load to auth. `TOKEN_TTL_S` sets the life (default 7200).
- `tokens` without `JWT_SECRET` signs each user in with a password. a hosted project limits sign-ins for each ip address, so this can be slow.

between runs:

```bash
node loadtest/capacity/seed.mjs verify     # seats, orders and check-ins are consistent. exit code 1 if not.
node loadtest/capacity/seed.mjs reset      # frees all seats, deletes the orders, undoes all check-ins
```

when you are done:

```bash
node loadtest/capacity/seed.mjs teardown   # deletes the event and the loadtest users from the state file
```

- `teardown` deletes only the event and the users that `seed` wrote to the state file.
- it reads each email from the server again. it deletes only `loadtest+N@loadtest.invalid` accounts.
- if the state file is lost, use `teardown --by-pattern`. it finds the same users by their email.

## scenario a: on-sale rush

`BUYERS` signed-in users arrive in `WINDOW_S` seconds. each one loads the event page data and the checkout page data. then each one buys one ticket.

```bash
# database only
k6 run -e SUPABASE_URL=$SUPABASE_URL -e ANON_KEY=$ANON_KEY -e SERVICE_ROLE_KEY=$SERVICE_ROLE_KEY \
  -e MODE=db -e BUYERS=1250 -e WINDOW_S=60 \
  --summary-export loadtest/capacity/out/onsale-db-60s.json loadtest/capacity/onsale.js

# full edge function, with stripe
k6 run -e SUPABASE_URL=$SUPABASE_URL -e ANON_KEY=$ANON_KEY \
  -e MODE=full -e BUYERS=1250 -e WINDOW_S=60 \
  --summary-export loadtest/capacity/out/onsale-full-60s.json loadtest/capacity/onsale.js
```

- `MODE=db` gives the database ceiling. it sends the same reads and writes as `createTicketCheckout`, in the same order, through the rest api: caller profile, tier, event, payout account, `reserve_tier_seats`, order insert, order update. the edge runtime and stripe are not on the path.
- `MODE=full` gives the latency that a buyer sees. it calls the real `createTicketCheckout` function. each call makes one stripe checkout session.
- stripe test mode permits about 25 requests each second. a rush of 1,250 users in 30 s or 60 s is faster than that. thus `MODE=full` shows the stripe test limit before it shows the limit of the app. `checkout_stripe_rate_limited` counts those answers. they are not counted as errors.
- to find where the app breaks, use `MODE=db`. to see the full path, use `MODE=full` with `WINDOW_S=120` or more (about 10 requests each second).
- `WINDOW_S`: 30, 60 or 120 are good values. `RAMP_SHAPE`: `uniform` (default), `front` (half of the users in the first quarter) or `instant`.
- `BUYERS` more than `TICKETS` tests the sold-out path. `checkout_sold_out` counts those answers. they are not errors.
- `PAGE_READS=0` skips the page data. `THINK_S` adds a pause before the purchase.
- run `seed.mjs verify` after each run, then `seed.mjs reset`.

pass or fail (change with the env var in brackets):

- `onsale_errors` below 1% (`MAX_ERROR_RATE`)
- `checkout_ms` p95 below 1500 ms for `db`, 4000 ms for `full` (`CHECKOUT_P95_MS`)
- `checkout_ms` p99 below 3000 ms for `db`, 8000 ms for `full` (`CHECKOUT_P99_MS`)
- `page_reads_ms` p95 below 2000 ms (`PAGE_P95_MS`)
- `seed.mjs verify` prints no `FAIL` line. sold + reserved is never more than the tier quantity.

## scenario b: door, steady state

`GUESTS` users keep a live pass open. `SCANNERS` door staff scan them.

```bash
k6 run -e SUPABASE_URL=$SUPABASE_URL -e ANON_KEY=$ANON_KEY \
  -e GUESTS=1250 -e SCANNERS=20 -e POLL_INTERVAL_S=30 -e DURATION_S=600 \
  --summary-export loadtest/capacity/out/door-poll30-s20.json loadtest/capacity/door.js
```

- each guest opens the pass at a time in the first `RAMP_S` seconds (default 230).
- each guest then polls the event every `POLL_INTERVAL_S` seconds. 30 is production today. 300 is PR #254.
- one poll is the four requests of `Event.filter({ id })` in `src/api/data.js`.
- each guest calls `liveQrBatch` every `BATCH_INTERVAL_S` seconds (default 230, the value in `GuestPass.jsx`).
- scanners start at `SCAN_START_S` (default `RAMP_S`). each scanner is signed in as door staff of the event.
- one scan is two `validateQR` calls, as in the scanner page: one to look, one with `action: check_in`.
- each scanner waits `SCAN_MIN_S` to `SCAN_MAX_S` seconds between scans (default 2 to 3).
- each guest is scanned one time. the scanners stop when all guests are checked in. with 1,250 guests and 20 scanners that is about 3 minutes.
- `SCAN_CODE_SOURCE=batch` (default): the scanner gets the code of the guest from `liveQrBatch`. this adds one `liveQrBatch` call for each scan.
- `SCAN_CODE_SOURCE=local`: k6 signs the code with the seeded `qr_secret`. scans then add no `liveQrBatch` load.
- `SCAN_CODE_FORMAT=auto` (default): scans send the compact `DM3` code, as current clients do. `SCAN_CODE_FORMAT=v2`: scans send the JSON code of iOS builds up to 1.0.5.
- `SCANNERS` is 50 at most. it is also limited by the number of seeded staff.
- run `seed.mjs verify` after each run. `checked_in` must equal `scans_checked_in`. then run `seed.mjs reset`.

pass or fail:

- `door_errors` below 1% (`MAX_ERROR_RATE`)
- `scan_validate_ms` and `scan_checkin_ms` p95 below 1500 ms, p99 below 3000 ms (`SCAN_P95_MS`, `SCAN_P99_MS`)
- `live_batch_ms` p95 below 1500 ms (`BATCH_P95_MS`)
- `event_poll_ms` p95 below 2000 ms (`POLL_P95_MS`)
- `scans_checked_in` more than 0

## how to read the result

- k6 prints `med` (p50), `p(95)` and `p(99)` for each latency metric.
- `http_reqs` shows the requests each second.
- use `onsale_errors` and `door_errors` for the error rate.
- do not use `http_req_failed` for the error rate. it also counts the expected 400 answers: "sold out", and "ticket not active" after a check-in.
- the tag `name` splits `http_req_duration` by request type in the json export.
- k6 exits with a code that is not 0 when a threshold fails.

## stripe

`MODE=full` needs a host that can receive payouts. `createTicketCheckout` refuses the sale if not.

- the host profile needs `stripe_onboarding_status = 'active'` and a `stripe_account_id`.
- the account must be a connected account of the stripe test account whose key is `STRIPE_TEST_SECRET_KEY` on the target.
- the account must have `charges_enabled` and an active `transfers` capability. if not, stripe refuses each session.
- give the id to the seed: `HOST_STRIPE_ACCOUNT_ID=acct_... node loadtest/capacity/seed.mjs seed`.
- without it, the seed leaves the host as not payout-ready. then only `MODE=db` runs.
- each `MODE=full` purchase leaves one open checkout session in the stripe test account. it expires after 31 minutes.

## local check

```bash
supabase functions serve --env-file <file with only AUTOMATION_SECRET and APP_ORIGIN>
eval "$(supabase status -o env | grep -E '^(API_URL|ANON_KEY|SERVICE_ROLE_KEY|JWT_SECRET)=' | sed 's/^/export /')"
export SUPABASE_URL=$API_URL
USERS=70 TICKETS=50 GUESTS=60 node loadtest/capacity/seed.mjs seed
node loadtest/capacity/seed.mjs tokens
k6 run -e SUPABASE_URL=$SUPABASE_URL -e ANON_KEY=$ANON_KEY -e SERVICE_ROLE_KEY=$SERVICE_ROLE_KEY \
  -e MODE=db -e BUYERS=60 -e WINDOW_S=10 loadtest/capacity/onsale.js
k6 run -e SUPABASE_URL=$SUPABASE_URL -e ANON_KEY=$ANON_KEY \
  -e SCANNERS=5 -e DURATION_S=75 -e POLL_INTERVAL_S=10 -e BATCH_INTERVAL_S=25 -e RAMP_S=15 loadtest/capacity/door.js
node loadtest/capacity/seed.mjs verify
node loadtest/capacity/seed.mjs teardown
```

- do not load `supabase/functions/.env.local` into the functions server. it can contain a real mail key.
