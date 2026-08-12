# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A trial-class booking backend for Ottodot (take-home project). Node.js +
TypeScript + Express, raw SQL against Postgres via the `pg` driver (no ORM).
The core concern of this codebase is correctness under concurrency: no
duplicate confirmed bookings for the same child+class, no overbooking beyond
a class's capacity (4 by default), and a specific last-seat race between two
users paying for the same final seat must resolve to at most one confirmed
booking.

## Commands

```bash
npm run dev              # start dev server (tsx, no build step) on :3000
npm run build             # tsc -> dist/
npm start                 # run built server (node dist/server.js)

npm run db:setup           # apply db/schema.sql then db/seed.sql to $DATABASE_URL (reads .env)
npm run db:setup:test      # same, against $TEST_DATABASE_URL

npm test                   # vitest run (all test files)
npx vitest run tests/booking.test.ts   # run a single test file
npx tsc --noEmit           # typecheck only
```

Tests require a real local Postgres reachable via `TEST_DATABASE_URL` (or
they fall back to `postgresql://user@localhost:5432/ottodot_trial_booking_test`
— see `tests/setup.ts`). There is no Docker setup; Postgres is expected to
already be running locally (e.g. via Homebrew) with `psql`/`createdb` on
`PATH`. `db/setup.sh` sources `.env` itself since npm script shells don't
auto-load it — don't rely on `dotenv` for shell-level scripts, only for the
Node process (`src/server.ts` calls `import "dotenv/config"`).

## Architecture

- `src/bookings.ts` — booking CRUD + SQL: `createBooking`,
  `getBooking`/`getBookingDetail`, `listTrialClasses`, `getRoster`, plus
  parent/student helpers for the login flow (`listParents`,
  `listStudentsByParent`, etc.).
- `src/payments.ts` — gateway webhook/event handling, keyed off the mocks in
  `src/gateway/`: `initiatePayment` (starts a payment intent), `payAndSettle`
  (the synchronous "instant demo" shortcut used by the `/pay` routes), and
  `handleGatewayEvent`/`claimSeatOrReject` (the real async settle path — the
  seat-claim transaction runs here, triggered by a signed webhook at
  `POST /api/gateway/webhook`).
- **Last-seat race handling** (the crux of this codebase): the seat claim
  (`claimSeatOrReject` in `src/payments.ts`, the direct successor of the
  original in-house `confirmPayment`) runs inside a single DB transaction
  that does `SELECT ... FOR UPDATE` on the `trial_classes` row before
  re-counting confirmed bookings. This serializes concurrent payment
  confirmations for the *same class* on that row lock, so of two racers only
  one can ever see `count < capacity` and confirm. A partial unique index in
  `db/schema.sql` (`bookings(student_id, trial_class_id) WHERE
  status = 'confirmed'`) is a second, independent DB-level guarantee against
  duplicate confirmed rows. The claim also pre-checks for an
  already-confirmed booking by the same student for the class before
  attempting to confirm, so hitting that unique index in practice returns a
  clean `payment_failed` instead of an unhandled 500 (this was a real bug
  found during review — don't remove this check).
- **Booking status** is the single source of truth for whether a seat
  counts: only `status = 'confirmed'` counts against capacity or appears on
  a roster. Flow: `pending_payment` → `confirmed` or `payment_failed`.
  `payment_failed` is terminal (not retryable — a fresh booking must be
  created instead). `cancelled` is modeled in the schema but has no wired-up
  endpoint.
- **One UI, served as static files** by the same Express app from
  `src/public/` (styled with Tailwind via the Play CDN). `/` redirects to the
  parent-facing flow at `/flow/login.html` (Log in → Booking → Payment →
  Roster) built around a logged-in parent (email-only demo login, no
  password): booking is scoped to the parent's own children. The Payment step
  goes through the async gateway surface (`POST /api/session/pay/start` →
  `flow/gateway-checkout.html` → signed webhook at
  `POST /api/gateway/webhook`). A server-side session (`express-session`,
  in-memory store, cookie-based) tracks "which parent, which booking is this
  browser working on" instead of passing IDs around. Session-scoped API routes
  (`/api/session*` and `/api/parents`) live alongside the plain ones in
  `src/app.ts`.
- **Gateway is chosen per checkout, not per deploy**: the Payment step lets
  the parent pick between the two mock adapters — authorize+capture
  (`authorize_capture`, `src/gateway/authorizeCaptureGateway.ts`) or
  charge+refund (`hosted_checkout`, `src/gateway/hostedCheckoutGateway.ts`).
  The chosen mode is stored on the session (`req.session.gatewayMode`) and
  threaded through `pay/start` → `_mock/complete` → `webhook` so a payment
  intent is always completed/settled by the same adapter
  (`getGatewayForMode` in `src/gateway/index.ts`). Simulated payment failures
  happen *inside* the gateway page: `flow/gateway-checkout.html` passes
  `forceDecline` to `POST /api/gateway/_mock/complete`, which drives a
  `charge.failed` webhook. (`/api/bookings/:id/pay` and `payAndSettle` remain
  as the synchronous, config-driven surface used by tests.)
- `db/schema.sql` — drops and recreates all tables (not additive
  migrations); `db/seed.sql` depends on running immediately after it and
  hardcodes IDs (e.g. booking id 9 is the payment-failure demo booking,
  class id 2 is the "3/4 confirmed, one seat left" race-demo class). If you
  change seed data, check `tests/helpers.ts` (`resetDb`) and both test files
  for hardcoded assumptions about seeded IDs/counts.
- Tests (`tests/booking.test.ts`, `tests/plan.test.ts`) call `resetDb()`
  (re-applies schema + seed) in `beforeEach`, then drive the app through
  `supertest` — no mocking of the DB layer. The last-seat race is tested
  with genuinely concurrent requests via `Promise.all`, not simulated.

## Key docs already in the repo

- `README.md` — how to run, full design rationale for the race-condition
  approach and tradeoffs, what was cut, assumptions.
- `AI_USAGE.md` — required disclosure doc for this take-home.
