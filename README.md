# Ottodot Trial Booking Reliability — Take-Home

A minimal, backend-led implementation of trial-class booking for Ottodot,
focused on correctness under concurrency and payment-failure edge cases
rather than UI polish.

## Stack

Node.js + TypeScript, Express, raw SQL against Postgres (`pg` driver, no
ORM), vitest + supertest for tests, static HTML/JS pages (Tailwind via the
Play CDN, no build step) for manual demoing. No Docker — targets a local
Postgres instance directly.

## How to run

Prerequisites: Node 18+, a running local Postgres server, `psql`/`createdb`
on your `PATH`.

```bash
npm install

createdb ottodot_trial_booking
cp .env.example .env   # DATABASE_URL defaults to postgresql://$(whoami)@localhost:5432/ottodot_trial_booking
npm run db:setup       # applies db/schema.sql then db/seed.sql

npm run dev             # starts the server on http://localhost:3000
```

A single parent-facing flow is served by the app (styled with Tailwind via
the Play CDN — needs internet in the browser):

- `http://localhost:3000/` redirects to `http://localhost:3000/flow/login.html`
  — the parent flow (**Log in → Booking → Payment → Roster**). A parent logs
  in (demo, email only — no password), then books a class for **their own
  children** rather than picking any student. A server-side session (cookie,
  `express-session`) carries "which parent, which booking is this browser
  currently working on" between pages; the Payment page lets the parent pick
  a gateway (charge &amp; refund vs. authorize &amp; capture) and redirects to
  a gateway-hosted checkout page (`flow/gateway-checkout.html`, a simulated
  Acme Pay page) where a declined card can be simulated and which delivers
  the signed webhook back to the app to settle the booking.
  The Payment page doubles as the "show booking status after submission"
  view and the Roster page as the "roster for admin/teacher plus the
  parent's own booking status" view.

Demo parent accounts (from `db/seed.sql`): `alice@example.com` (kids:
Chandra, Dewi) and `budi@example.com` (kids: Eka, Fajar).

Or drive the API directly:

```bash
curl localhost:3000/api/trial-classes
curl localhost:3000/api/trial-classes/2/roster
curl -X POST localhost:3000/api/bookings -H 'Content-Type: application/json' \
  -d '{"studentId":1,"trialClassId":1}'
# -> use the "id" from the response above as :bookingId below

# /pay is the "instant demo" shortcut: it creates a gateway payment intent
# and immediately settles it (same handleGatewayEvent logic a real webhook
# would trigger, just synchronous). See "Payment gateway integration" below
# for the real async webhook surface.
curl -X POST localhost:3000/api/bookings/<bookingId>/pay -H 'Content-Type: application/json' -d '{}'
# booking 9 (seed data) is a pending booking wired for the declined-charge demo:
curl -X POST localhost:3000/api/bookings/9/pay -H 'Content-Type: application/json' \
  -d '{"simulateFailure":true}'

# Try the authorize/capture settlement mode instead of the default hosted-checkout
# (charge-then-refund) mode:
PAYMENT_GATEWAY_MODE=authorize_capture npm run dev
```

### Tests

```bash
createdb ottodot_trial_booking_test
TEST_DATABASE_URL="postgresql://$(whoami)@localhost:5432/ottodot_trial_booking_test" npm test
```

`tests/booking.test.ts` resets the test database (schema + seed) before every
test, then exercises the four required edge cases end-to-end through the HTTP
API, including the last-seat race run as two genuinely concurrent requests
(`Promise.all`).

## What I built

- **Data model**: `parents`, `students`, `trial_classes`, `bookings`
  (`pending_payment | confirmed | payment_failed | cancelled`), `payments`
  (gateway-aware payment log: charge/authorization status *and* refund/void
  status, kept separate — see "Payment gateway integration" below). See
  `db/schema.sql`.
- **API**: `GET /api/trial-classes` (list + seats remaining),
  `GET /api/trial-classes/:id/roster` (admin/teacher view),
  `POST /api/bookings` (create a pending booking),
  `POST /api/bookings/:id/pay` (starts + instantly settles a mock gateway
  payment, the "confirm" step), `GET /api/bookings/:id` (status lookup),
  `POST /api/gateway/webhook` + `POST /api/gateway/_mock/complete` (the real
  async gateway surface, signature-verified and idempotent).
  Login + session-scoped equivalents used by the parent flow:
  `GET /api/parents` (demo login directory), `POST /api/session/login`
  (email → sets the logged-in parent), `POST /api/session/logout`,
  `GET /api/session` (current parent + their students + in-progress
  booking), `POST /api/session/book` (scoped to the parent's own children),
  `POST /api/session/pay/start` (create a gateway payment intent before
  redirecting to the gateway-hosted checkout page), `POST /api/session/pay`
  (instant sync shortcut), `POST /api/session/reset` — same underlying
  logic, just keyed off the session cookie instead of a bookingId in the
  request and limited to the parent's own students.
- **Seed data** (`db/seed.sql`): a class with open seats, a class with
  exactly 3/4 confirmed (used for the race demo — one seat left), a full
  4/4 class (overbooking demo), a pre-existing confirmed booking (duplicate
  demo), and a pending booking (id 9) wired for the declined-charge demo.
- **UI**: a single parent-facing flow (`/` redirects to
  `/flow/login.html` — Log in → Booking → Payment → Roster) served as static
  files from `src/public/flow/`, styled with Tailwind via the Play CDN. No
  separate admin single-page UI; `POST /api/bookings` and
  `POST /api/bookings/:id/pay` remain as the unauthenticated API surface.

## The last-seat race (required scenario)

**Scenario**: User A selects the last slot and goes to pay; User B selects
the same slot and pays first; User A then tries to pay.

**Approach**: selecting a slot never reserves a seat — it only creates a
`pending_payment` booking row, which is cheap and side-effect free. The seat
count is authoritatively checked **and** the booking confirmed **atomically**
inside a single database transaction, triggered by a gateway webhook event
(`handleGatewayEvent` → `claimSeatOrReject` in `src/payments.ts` — this is
the direct successor of the original in-house `confirmPayment`, same lock
order, now driven by `charge.succeeded`/`charge.authorized` instead of a
direct call; see "Payment gateway integration" below and
`PAYMENT_RACE_CONDITION.md` for the full design):

```sql
BEGIN;
SELECT id FROM bookings WHERE id = $bookingId FOR UPDATE;             -- lock this booking
SELECT id, capacity FROM trial_classes WHERE id = $classId FOR UPDATE; -- lock the class
SELECT count(*) FROM bookings WHERE trial_class_id = $classId AND status = 'confirmed';
-- if count >= capacity: mark this booking payment_failed (reason seat_lost), COMMIT,
--   then refund (hosted checkout) or void the auth hold (authorize/capture)
-- else: insert into payments, mark this booking confirmed, COMMIT,
--   then capture the hold if the gateway used authorize/capture
```

`SELECT ... FOR UPDATE` on the `trial_classes` row means two concurrent
webhook deliveries for the *same class* serialize on that row lock: whichever
transaction commits first releases the lock, and the second transaction then
re-reads the confirmed count with the first transaction's write already
visible. So of User A and User B racing for the last seat, exactly one will
observe `count < capacity` and confirm; the other will deterministically see
the class full and get `payment_failed` / `seat_lost` — never both confirmed,
never neither. This holds regardless of gateway settlement mode; the
`describe.each` block in `tests/booking.test.ts` runs the race against both
mock adapters to prove it.

As a second, independent safety net, `bookings` has a **partial unique
index**: `UNIQUE (student_id, trial_class_id) WHERE status = 'confirmed'`.
This means even if there were an application bug or a retried request, the
database itself physically cannot hold two confirmed rows for the same
child+class — this is what actually stops a duplicate *confirmed* booking,
independent of the row-lock logic above.

**Why this approach over alternatives:**
- *Optimistic locking (version column + retry)* works too, but under real
  contention (many parents racing one seat) it means visible retries/errors
  to the user for something the backend can just resolve once. A single
  pessimistic lock on the class row is simpler to reason about and cheap at
  this scale (a handful of concurrent bookers per class, capacity 4).
- *Reserving a seat at "select slot" time* (e.g. a short-lived hold) would
  also work and arguably gives a nicer UX ("this seat is being held for you
  for 5 minutes"), but adds a hold/expiry state machine and a background
  sweep job — real scope for a 3-4 hour take-home. I chose the simpler
  "check-and-confirm atomically at payment time" model and called out the
  tradeoff below.

**Tradeoff accepted**: a `pending_payment` booking for a now-full class is
not proactively expired or cancelled by a background job. In practice this
means a parent who created a booking but abandoned checkout leaves a
harmless `pending_payment` row behind — it never counts toward capacity and
can never become `confirmed` for a full class (payment-time check catches
it), so it's a data-hygiene nit, not a correctness bug. Listed under "what
I'd do next."

## Payment gateway integration

Real payments go through a third-party gateway asynchronously (PCI-hosted
checkout, result via webhook), not an in-house synchronous call — see
`PAYMENT_RACE_CONDITION.md` for the full design rationale. This repo mocks
that integration (`src/gateway/`) behind one `PaymentGateway` interface, with
two adapter implementations. The gateway is chosen **per checkout**, not at
deploy: the Payment page (`/flow/payment.html`) lets the parent pick between
them, the choice is stored on the session (`gatewayMode`), and
`getGatewayForMode` in `src/gateway/index.ts` returns the matching adapter so
a payment intent is always completed/settled by the same one:

- **`hosted_checkout`** (default) — charges immediately on checkout
  completion. A losing racer has genuinely been charged, so the loser branch
  refunds them (`gateway.refund`, idempotency-keyed).
- **`authorize_capture`** — only places a hold on checkout completion. The
  winner's hold is captured; the loser's hold is voided
  (`gateway.void`) — no refund ever needed, no money moved for the loser at
  all. Preferred when the gateway supports it (see §5 of
  `PAYMENT_RACE_CONDITION.md`).

(`PAYMENT_GATEWAY_MODE` still sets the default used by the synchronous
`/pay` shortcut and the test suite.) Both adapters emit the same shape of
webhook event
(`charge.succeeded` / `charge.authorized` / `charge.failed`, plus
`refund.*`/`capture.succeeded`), handled by the single
`handleGatewayEvent`/`claimSeatOrReject` path in `src/payments.ts` — the
seat-claim transaction doesn't know or care which adapter is active.

- `POST /api/bookings/:id/pay` and `POST /api/session/pay` are the "instant
  demo" shortcut: they call `payAndSettle`, which starts a payment intent and
  immediately simulates the parent finishing checkout, synchronously
  returning `{ status, reason }`. Used by the test suite (and the legacy
  admin API surface).
- The real async surface — used by the parent flow (`/flow/payment.html`):
  `POST /api/session/pay/start` starts a payment
  (`initiatePayment` → `{ paymentIntentId, redirectUrl }`) and redirects the
  browser to the gateway-hosted checkout page
  (`/flow/gateway-checkout.html`, simulating redirecting to `Acme Pay`).
  There `POST /api/gateway/_mock/complete` simulates the parent finishing the
  gateway-hosted page (there's no real gateway/browser redirect in this
  take-home) and returns the resulting event + a valid HMAC signature;
  `POST /api/gateway/webhook` is what a real gateway would call — it verifies
  the signature (`X-Gateway-Signature`, constant-time compare) before
  touching any state, and is idempotent by `payments.gateway_charge_id` (a
  unique constraint), so redelivery of the same event is a no-op rather than
  a double-confirm or double-refund. The checkout page delivers the signed
  webhook to `/api/gateway/webhook` itself, exactly as a real gateway would,
  and the booking settles on arrival. `tests/booking.test.ts` exercises both
  properties directly.
- **What I deliberately simplified vs. the full design doc**: no outbox
  table or background worker process for refunds — `processRefund` runs
  right after the commit that sets `refund_pending`, with
  `processPendingRefunds` available as a crash-recovery sweep a real
  scheduler would call periodically. No nightly `reconJob` for orphaned
  charges/stuck refunds/stale auths — documented as a next step, same as the
  original design doc's recommendation, not built here.

## Backend design summary

- **Data model**: see `db/schema.sql`. Booking status is the single source
  of truth for "did this seat count" — only `status = 'confirmed'` counts
  against capacity or appears on the roster.
- **Key endpoints**: listed above; booking CRUD lives in `src/bookings.ts`,
  payment/seat-claim logic in `src/payments.ts`, gateway mocks in
  `src/gateway/`, wired to routes in `src/app.ts`.
- **Booking statuses**: `pending_payment` (created, awaiting payment) →
  `confirmed` (paid, holds a seat) or `payment_failed` (payment declined or
  seat lost to a competitor); `cancelled` is modeled in the schema/status
  check constraint for completeness (e.g. a future "parent cancels" action)
  but no endpoint exercises it in this slice — deliberately cut, see below.
- **Duplicate bookings**: prevented at three layers — an app-level check at
  booking creation time (fast-path, good error message); a check inside the
  payment transaction for the edge case where a student ends up with *two*
  separate `pending_payment` bookings for the same class (e.g. two tabs) —
  the second `pay` call sees the first already confirmed and fails cleanly
  with `payment_failed`/`duplicate_confirmed` instead of hitting a raw
  constraint violation; and a DB-level partial unique index enforced
  unconditionally underneath both (the real guarantee).
- **Payment failure**: on a declined charge, a duplicate, or a lost seat, the
  booking is marked `payment_failed` and a row is logged in `payments` (with
  `reason` distinguishing which) — it is never written as `confirmed`, so it
  never appears on the roster or counts toward capacity. `payments` also
  separately tracks whether money moved and was refunded/voided (see
  "Payment gateway integration") — `payment_failed` no longer implies "no
  money moved."
- **Two users competing for the last seat**: see above — row lock on the
  class + atomic recount-and-confirm in one transaction.
- **Where checks live**:
  - *UI*: none load-bearing — it's a thin client over the API, purely for
    demoing the flow.
  - *Backend (application code)*: input validation, the duplicate-booking
    fast-path check, orchestrating the payment transaction.
  - *Database*: the two invariants that must never be violated no matter
    what the application does — no duplicate confirmed bookings (partial
    unique index) and no two transactions confirming the same last seat
    (row lock + recount inside one transaction). These are deliberately
    pushed to Postgres rather than trusted to application code, since
    application code can have bugs or run as multiple instances.
  - *Background job*: none in this slice (see "what I'd do next" — expiring
    stale `pending_payment` rows would belong here).

## Assumptions

- Auth is simulated for the demo: a parent "logs in" by entering their
  email (no password), and the session flow then only lets them book for
  their own children (`students.parent_id`). The session cookie identifies a
  *parent session and their in-progress booking*, not a verified identity.
  The legacy `POST /api/bookings` admin endpoint still takes any student ID.
- "Payment" is mocked: the gateway checkout page (`/flow/gateway-checkout.html`)
  decides success vs. a declined card (`forceDecline` → a `charge.failed`
  webhook), so a failure is simulated *inside* the gateway, not by the app.
  The synchronous `/pay` surface can also be told to fail via
  `{"simulateFailure": true}`; no real payment gateway is contacted.
- Capacity is fixed per class at creation time (`trial_classes.capacity`,
  defaults to 4 per the brief) rather than a global constant, so different
  trial classes could in principle have different caps.
- "Duplicate booking" means the same *student*, not the same *parent* —
  a parent can book multiple children into the same class.

## What I deliberately cut

- No real auth — the parent flow "logs in" by email with no password (see
  Assumptions); the admin `/api/bookings` endpoint is unauthenticated. The
  `express-session` store is the default in-memory one (fine for a
  single-process demo; would need a shared store like Redis behind more than
  one server instance).
- No cancellation endpoint (status is modeled, action isn't wired up).
- No background job to expire abandoned `pending_payment` rows or to notify
  users when a seat frees up.
- No pagination/filtering on classes or rosters (dataset is tiny by design).
- No retry/idempotency key on the `pay` endpoint beyond what the status
  check already provides (a booking already `confirmed` or `payment_failed`
  can't be paid again — `BOOKING_NOT_PAYABLE`).
- No real payment integration, obviously.

## What I'd monitor after release

- Rate of `payment_failed` with `reason = seat_lost` — a proxy for how often
  users are actually racing each other for last seats; if it's high, that's
  a signal to invest in the "hold a seat" UX instead.
- Time spent in `pending_payment` before either payment or abandonment — to
  size a future expiry job.
- Postgres lock wait time on `trial_classes` rows during the payment
  transaction — the row lock is intentionally a serialization point; if a
  single popular class gets hot, this is where contention would show up.
- 5xx rate / unhandled errors from `/api/bookings/:id/pay` specifically,
  since that's the money-path endpoint.

## What I'd do next with more time

- A background sweep to expire long-idle `pending_payment` bookings.
- A short-lived seat "hold" at slot-selection time for a friendlier race UX,
  instead of only resolving the race at payment time.
- Idempotency keys on `POST /api/bookings` and `.../pay` for safe client
  retries over flaky networks.
- Real auth (passwords, verified parent identity) instead of the email-only
  demo login, plus scoping `POST /api/bookings` itself rather than just the
  session flow.
- A cancellation endpoint + freeing the seat back up.

## Time spent

Single focused session, working within the 3-4 hour cap suggested by the
brief; AI-assisted throughout (see `AI_USAGE.md`).
