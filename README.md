# Ottodot Trial Booking Reliability — Take-Home

A minimal, backend-led implementation of trial-class booking for Ottodot,
focused on correctness under concurrency and payment-failure edge cases
rather than UI polish.

## Stack

Node.js + TypeScript, Express, raw SQL against Postgres (`pg` driver, no
ORM), vitest + supertest for tests, one static HTML/JS page for manual
demoing. No Docker — targets a local Postgres instance directly.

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

Two demo UIs are served by the same app, both against the same API/data:

- `http://localhost:3000/` — a single page with book/pay/roster all inline,
  a bookingId typed in by hand to move between steps.
- `http://localhost:3000/flow/booking.html` — a 3-page flow (**Booking →
  Payment → Roster**) that mirrors how a real product would split this up.
  It uses a server-side session (cookie, `express-session`) to carry "which
  booking is this browser currently working on" between pages instead of the
  user copying a booking ID around; the Payment page simulates a redirect to
  a payment gateway. Each page also doubles as the required "show booking
  status after submission" (Payment page) and "roster for admin/teacher, and
  the parent's own booking status" (Roster page) views.

Or drive the API directly:

```bash
curl localhost:3000/api/trial-classes
curl localhost:3000/api/trial-classes/2/roster
curl -X POST localhost:3000/api/bookings -H 'Content-Type: application/json' \
  -d '{"studentId":1,"trialClassId":1}'
# -> use the "id" from the response above as :bookingId below
curl -X POST localhost:3000/api/bookings/<bookingId>/pay -H 'Content-Type: application/json' -d '{}'
# booking 9 (seed data) is a pending booking wired for the payment-failure demo:
curl -X POST localhost:3000/api/bookings/9/pay -H 'Content-Type: application/json' \
  -d '{"simulateFailure":true}'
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
  (`pending_payment | confirmed | payment_failed | cancelled`),
  `payment_attempts` (mock payment log). See `db/schema.sql`.
- **API**: `GET /api/trial-classes` (list + seats remaining),
  `GET /api/trial-classes/:id/roster` (admin/teacher view),
  `POST /api/bookings` (create a pending booking),
  `POST /api/bookings/:id/pay` (mock payment, the "confirm" step),
  `GET /api/bookings/:id` (status lookup).
  Session-scoped equivalents used by the 3-page flow: `GET /api/session`
  (current student/booking + status), `POST /api/session/book`,
  `POST /api/session/pay`, `POST /api/session/reset` — same underlying
  `bookings.ts` logic, just keyed off the session cookie instead of a
  bookingId in the request.
- **Seed data** (`db/seed.sql`): a class with open seats, a class with
  exactly 3/4 confirmed (used for the race demo — one seat left), a full
  4/4 class (overbooking demo), a pre-existing confirmed booking (duplicate
  demo), and a pending booking wired for the payment-failure demo.
- A bare single-page UI over the same API.

## The last-seat race (required scenario)

**Scenario**: User A selects the last slot and goes to pay; User B selects
the same slot and pays first; User A then tries to pay.

**Approach**: selecting a slot never reserves a seat — it only creates a
`pending_payment` booking row, which is cheap and side-effect free. The seat
count is authoritatively checked **and** the booking confirmed **atomically**
inside a single database transaction, at payment-confirmation time
(`confirmPayment` in `src/bookings.ts`):

```sql
BEGIN;
SELECT id FROM bookings WHERE id = $bookingId FOR UPDATE;             -- lock this booking
SELECT id, capacity FROM trial_classes WHERE id = $classId FOR UPDATE; -- lock the class
SELECT count(*) FROM bookings WHERE trial_class_id = $classId AND status = 'confirmed';
-- if count >= capacity: mark this booking payment_failed (reason seat_lost), COMMIT
-- else: insert payment_attempts, mark this booking confirmed, COMMIT
```

`SELECT ... FOR UPDATE` on the `trial_classes` row means two concurrent
`pay` calls for the *same class* serialize on that row lock: whichever
transaction commits first releases the lock, and the second transaction then
re-reads the confirmed count with the first transaction's write already
visible. So of User A and User B racing for the last seat, exactly one will
observe `count < capacity` and confirm; the other will deterministically see
the class full and get `payment_failed` / `seat_lost` — never both confirmed,
never neither.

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

## Backend design summary

- **Data model**: see `db/schema.sql`. Booking status is the single source
  of truth for "did this seat count" — only `status = 'confirmed'` counts
  against capacity or appears on the roster.
- **Key endpoints**: listed above; logic lives in `src/bookings.ts`,
  wired to routes in `src/app.ts`.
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
- **Payment failure**: `POST /api/bookings/:id/pay` runs the mock payment
  inside the same transaction as the capacity check; on failure (simulated
  or seat-lost) the booking is marked `payment_failed` and a row is logged
  in `payment_attempts` — it is never written as `confirmed`, so it never
  appears on the roster or counts toward capacity.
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

- No real auth — parent/student are just IDs passed in (this take-home is
  about booking reliability, not auth). The 3-page flow's session cookie
  identifies a *browser tab's in-progress booking*, not an authenticated
  parent.
- "Payment" is mocked: `POST /api/bookings/:id/pay` either succeeds or is
  told to fail via `{"simulateFailure": true}`; no real payment gateway.
- Capacity is fixed per class at creation time (`trial_classes.capacity`,
  defaults to 4 per the brief) rather than a global constant, so different
  trial classes could in principle have different caps.
- "Duplicate booking" means the same *student*, not the same *parent* —
  a parent can book multiple children into the same class.

## What I deliberately cut

- No real auth. The 3-page flow's `express-session` uses the default
  in-memory store (fine for a single-process demo; would need a shared store
  like Redis behind more than one server instance).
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
- Real auth (parent identity tied to their students).
- A cancellation endpoint + freeing the seat back up.

## Time spent

Single focused session, working within the 3-4 hour cap suggested by the
brief; AI-assisted throughout (see `AI_USAGE.md`).
