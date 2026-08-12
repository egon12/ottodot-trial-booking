# AI Usage

## Tools used

This take-home was built with several parallel AI-assisted sessions, all
working on the same repo. Details of each are preserved in the transcript
files at the repo root (`transcript*.md`).

- **Claude Code** (Anthropic, Claude Sonnet 5) — the primary implementation
  agent. Planned and built the whole backend (schema, seed data, Express
  routes, transactional payment/confirmation logic), the vitest/supertest
  suite including the concurrent last-seat race test, the minimal single-page
  UI, the `README.md`, and the original `AI_USAGE.md`. It also added the
  3-page session-based flow (`/flow/*`) with `express-session` and the
  `/api/session*` routes, and generated `CLAUDE.md`.
- **opencode** — a parallel verification/QA agent. Created `TEST_PLAN.md`
  (BDD), `VERIFICATION.md` (coverage matrix + findings F1–F4), and
  `tests/plan.test.ts` (15 tests covering the whole plan), and wrote
  `PAYMENT_RACE_CONDITION.md` (PCI-DSS gateway + refund design).
- **opencode (second session)** — restyled the UI with Tailwind, replaced the
  student dropdown with a parent login flow (scoping bookings to the logged-in
  parent's own children), and rewired the parent payment flow through the
  async signed-webhook gateway path.
- A further implementation agent's **gateway work** (`src/gateway/`,
  `src/payments.ts`, `src/webhookSigning.ts`, the `payment_attempts` →
  `payments` schema rename) was already present in the repo when the second
  opencode session ran; that session integrated with it rather than reworking
  it.

Multiple agents editing the same repo concurrently is exactly the kind of
situation the take-home's "last-seat race" coding is about — so several of the
most valuable fixes came from these agents cross-checking each other rather
than from any single pass.

## What I used AI for

- Turning the take-home brief into a concrete plan (data model, endpoints,
  race-condition strategy) and getting my sign-off before writing code.
- Writing the schema, Express routes, the transactional payment/confirmation
  logic, the vitest/supertest suite (including the concurrent race test),
  seed data, and the demo UI.
- A parallel agent writing the BDD test plan and a 15-test verification suite
  separate from the implementation target, so the product spec and the
  implementation could be checked against each other.
- Another session restyling the UI (Tailwind), adding parent login, and
  wiring the real async gateway payment path end-to-end.
- Running the server and `curl` sequences to manually verify each required
  edge case, running the full test suite + `tsc --noEmit`, and generating
  agent-agreements like `CLAUDE.md`.

## Where AI helped me move faster

Going from "read the brief" to a concrete, checkable plan (schema + endpoints
+ the row-locking strategy for the race condition) took one planning pass, and
delegating implementation, verification, and UI work to parallel agents meant
the spec, tests, backend, and UI advanced at the same time instead of
sequentially. Having the plan written down up front made it possible to sanity
check the concurrency approach against the exact required scenario (User A/B
racing for the last seat) before any SQL was written.

## Where I disagreed with, corrected, or rejected AI output

- **Storage choice**: Before implementation I was asked to choose between
  Docker-based Postgres, hosted Postgres, and SQLite. I picked Postgres
  specifically because `SELECT ... FOR UPDATE` row locking under real
  concurrent connections is what actually proves the last-seat race is
  handled — that guarantee is weaker or differently-shaped with an
  embedded/single-connection engine. I also rejected the default Docker
  Compose suggestion once local Postgres was confirmed already running, to
  keep setup to "point at existing Postgres."
- **`payment_failed` semantics**: The verification agent's test plan assumed a
  failed payment could be retried on the same booking. The implementation
  treats `payment_failed` as terminal. I resolved this in favor of the
  implementation's terminal semantics and updated the plan/tests to match
  (recovery = create a fresh booking) rather than bending the data model.
- **A real bug the agents caught**: Paying a second `pending_payment` booking
  for the same student+class (e.g. two browser tabs) crashed with an unhandled
  500 from the raw DB unique-constraint violation. The verification agent
  flagged it (finding F1); the implementation agent fixed it by adding an
  explicit duplicate check inside the payment transaction so it returns a
  clean `payment_failed`/`duplicate_confirmed`. This was a genuine correctness
  bug surfaced by cross-checking, not by any single write.
- **A serialization wart**: `seats_remaining` was being returned as a JSON
  string (`"4"`) because Postgres `bigint` is not a JS number. I had the agent
  cast it with `::int` so the API returns a proper number.

## What I'd change about my AI workflow if I had to do this again

Several agents worked on the same directory concurrently, which caused
transient confusion (e.g. a test failing mid-session because another agent was
mid-rename of the payments schema). It worked out, but I'd:
- run the concurrency/race test *before* the non-concurrent CRUD tests,
  since it's the one edge case where "looks correct" and "is actually correct
  under real concurrent execution" can diverge; and
- coordinate the parallel agents more deliberately (clearer ownership of
  `db/schema.sql` and `src/payments.ts`), so commits land cleanly instead of
  needing merge juggling between sessions.

## How I verified the final implementation

- Manual `curl` walkthrough of every required scenario against the running dev
  server: listing classes, viewing a roster, duplicate-booking rejection,
  successful payment, simulated payment failure, and confirming rejected /
  failed bookings never appear on the roster or count toward capacity.
- Automated test suite (`npm test`) against a real local Postgres test
  database — covering duplicate confirmed booking rejection, overbooking
  rejection on a full class, payment failure leaving the booking off the
  roster, and the last-seat race (two payment confirmations fired
  concurrently via `Promise.all`, asserting exactly one `confirmed` / one
  `payment_failed` and that the roster never exceeds capacity), plus the
  full 15-test BDD verification suite.
- `npx tsc --noEmit` for type correctness across the whole project.
- End-to-end smoke test of the parent flow: login → book → gateway checkout →
  deliver signed webhook → status `confirmed`; and the declined-card path →
  `payment_failed`.
