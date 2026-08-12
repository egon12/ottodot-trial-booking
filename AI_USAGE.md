# AI Usage

## Tools used

Claude Code (Claude, Anthropic's CLI agent), used for the entire
implementation: planning, schema design, backend code, tests, seed data,
manual verification, and this documentation.

## What I used AI for

- Turning the take-home brief into a concrete plan (data model, endpoints,
  race-condition strategy) before writing any code, and getting my sign-off
  on that plan before implementation started.
- Writing the schema, Express routes, the transactional payment/confirmation
  logic, the vitest/supertest suite (including the concurrent race test),
  seed data, and the minimal HTML/JS demo page.
- Running the server and a sequence of `curl` calls to manually verify each
  required edge case (duplicate booking, full class, payment failure) before
  writing the automated tests, and running the full test suite + `tsc
  --noEmit` as a final check.

## Where AI helped me move faster

Going from "read the brief" to a concrete, checkable plan (schema +
endpoints + the specific row-locking strategy for the race condition) took
one planning pass instead of iterating live in code. Having the plan
written down up front made it possible to verify the concurrency approach
against the exact required scenario (User A/B racing for the last seat)
before any SQL was written, rather than discovering a race-condition bug
after the fact.

## Where I disagreed with / corrected the AI

Before implementation started, I was asked to choose between a Docker-based
Postgres setup, a hosted Postgres, and SQLite. I picked Postgres specifically
because `SELECT ... FOR UPDATE` row locking under real concurrent
connections is what actually proves the last-seat race is handled — that
guarantee is weaker or differently-shaped with an embedded/single-connection
engine. I also opted against a Docker Compose Postgres (the default AI
suggestion for reproducibility) once local Postgres was confirmed already
running on this machine, to keep the setup instructions to "point at
existing Postgres" instead of adding a Docker dependency reviewers may not
have installed.

## What I'd change about this AI workflow next time

I'd ask for the concurrency test to be written and run *before* the
non-concurrent CRUD tests, since it's the one edge case in this brief where
"looks correct" and "is actually correct under real concurrent execution"
can diverge — front-loading it would catch a race-handling bug earlier
rather than after the rest of the suite is already green.

## How I verified the final implementation

- Manual `curl` walkthrough of every required scenario against the running
  dev server: listing classes, viewing a roster, a duplicate-booking
  rejection, a successful payment, a simulated payment failure, and
  confirming rejected/failed bookings never appear on the roster or count
  toward capacity.
- Automated test suite (`npm test`, `tests/booking.test.ts`) run against a
  real local Postgres test database, covering: duplicate confirmed booking
  rejection, overbooking rejection on a full class, payment failure leaving
  the booking off the roster, and the last-seat race — two payment
  confirmations fired concurrently via `Promise.all` against the same
  last-seat class, asserting exactly one `confirmed` / one `payment_failed`
  and that the roster never exceeds capacity.
- `tsc --noEmit` for type correctness across the whole project.
