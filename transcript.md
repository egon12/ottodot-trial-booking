# Session Transcript — Ottodot Trial Booking Take-Home

Exported from the opencode session working on `/Users/user/Projects/ottodot-takehome`.
Format: user request → assistant actions → key outcomes.

---

## 1. Create a test plan (BDD/TDD, no code)

**User:** create a test plan in BDD/TDD format for the feature in `task.md`, as a `.md` file with no code.

**Actions:**
- Reviewed `task.md` (trial booking: choose child + class, pay, show status, roster; prevent duplicate confirmed bookings, overbooking >4, payment failure, last-seat race; required README/AI_USAGE submission).
- Written the user's own `tests/booking.test.ts` state — but at this point I only had `task.md` allowed.
- Created `TEST_PLAN.md` with BDD (Given/When/Then) scenarios:
  - §1 happy path: book available seat; status visible
  - §2 duplicates: same child+class reject; payment-time duplicate; same child in different classes OK
  - §3 capacity: 4th seat succeeds; full rejected; no payment when full
  - §4 payment failure: never confirms; recovery; seat release
  - §5 last-seat race: at most one confirmed; reversal; N-way concurrency
  - §6 roster: statuses; capacity/seats-remaining
  - §7 invariants: ≤4 confirmed; unique child+class; confirmed ⇒ paid; state machine
  - §8 seed data & one-command setup
  - Plus a scenario → test-layer mapping table.

**Outcome:** `TEST_PLAN.md` created.

---

## 2. Decide how to help the other (implementation) agent — not interfere

**User:** another agent is building the app; what should I do to help without interfering?

**My check of the other agent's work:**
- Stack: Node/TS, Express 5, Postgres (`pg`), Vitest + supertest.
- Already built: `db/schema.sql` (status CHECK constraint + unique partial index on `(student_id, trial_class_id) WHERE status='confirmed'`), `src/bookings.ts` (`createBooking`, `confirmPayment` with `SELECT … FOR UPDATE` row-lock on `trial_classes`, `getRoster`, `listTrialClasses`), `src/app.ts` (REST endpoints incl. `POST /api/bookings/:id/pay` with `simulateFailure`), `tests/booking.test.ts` (dup-confirmed 409, overbooking→`seat_lost`, payment-failure, concurrent race).
- Baseline `npm test`: 4/4 pass.
- Postgres running locally; `.jj` + git repo, no commits yet.

**Proposed non-interfering split:** they own implementation, I own the contract + verification (TEST_PLAN is the contract; VERIFICATION.md tracks coverage; black-box curl testing at the end). No edits to their `src/`, `tests/booking.test.ts`, README.

---

## 3. Are all TEST_PLAN scenarios covered?

**User:** are all tests in TEST_PLAN already covered by the created tests?

**Answer:** No. Of ~22 scenarios: ~5 directly tested (2.1, 3.2, 4.1, 5.1, 5.3-two-way, seed), several partial (2.2, 3.3, 6.1, 7.1, 7.2, 7.4), ~10 missing (1.1, 1.2, 2.3, 3.1, 4.2, 4.3, 5.2, 6.2, 7.3, part of 7.4), plus untested `/api/trial-classes`.

---

## 4. Create VERIFICATION.md

**User:** create VERIFICATION.md first.

**Actions:**
- Read `db/seed.sql` (class 1: 0 confirmed/open; class 2: 3 confirmed/1 seat left; class 3: 4 confirmed/full; booking id 9 pending for failure demo).
- Created `VERIFICATION.md`: scenario→coverage matrix with ✅/⚠️/❌/➡️ legend, seed reference table, tally (PASS 5, PARTIAL 7, MISSING 9, OUT 1), prioritized list of gap tests, flag that 5.2 (void/reversal) is a product gap not a test gap.

---

## 5. Add tests covering the whole TEST_PLAN

**User:** create more tests that cover all of TEST_PLAN.md.

**Actions:**
- Added `tests/plan.test.ts` (15 new tests) covering: happy path (1.1, 1.2), diff-class dup (2.3), last-seat via API (3.1), failed payment record when full (3.3), terminal recovery (4.2), seat release (4.3), 3-way race (5.3), roster statuses (6.1), seats_remaining (6.2), ≤4 invariant (7.1), DB unique-constraint test (7.2), confirmed⇒succeeded-payment (7.3), double-pay→`BOOKING_NOT_PAYABLE` (7.4).
- First run: 4 failures. Diagnosed each:
  - 2.2 **real bug** — paying a duplicate pending booking trips the unique index → unhandled **500**. Kept the test, marked `KNOWN BUG`, left failing on purpose.
  - 4.2 **design mismatch** — implementation treats `payment_failed` as terminal (`BOOKING_NOT_PAYABLE`), no same-booking retry. Updated test + TEST_PLAN 4.2/7.4 to match terminal semantics (recovery = new booking).
  - 4.3/6.2 **test strictness** — `seats_remaining` is `bigint`→string `"4"`. Cast with `Number(...)`; recorded as API wart.
- Added 7.2 DB-level test (unique index directly).
- Final run: **19 tests, 18 pass, 1 known-bug fail (2.2).**
- Rewrote `VERIFICATION.md`: 15 ✅, 1 🔴 (2.2), 1 ❌ (5.2), 1 ➡️ OUT (8.2), plus findings:
  - **F1** (🔴) 2.2 duplicate-pending pay crashes 500 → fix options for the agent.
  - **F2** (🟡) `seats_remaining` serializes as string.
  - **F3** (🟡) sign off: `payment_failed` is terminal (TEST_PLAN updated).
  - **F4** (❌) no void/reversal flow (5.2) — document as "did not build".

---

## 6. Payment race with an external gateway (PCI-DSS)

**User:** real payments redirect to a gateway / card input; PCI-DSS keeps card data out of our infra. If two bookings pass, two payments pass, one must be rejected → we must refund. Solve this in `PAYMENT_RACE_CONDITION.md`.

**Actions:**
- Created `PAYMENT_RACE_CONDITION.md`. Core argument: the race is **two `charge.succeeded` webhooks claiming one seat**, not money. Design:
  - PCI-compliant flow via hosted checkout / payment intents (SAQ-A; no card data in our system; only signed webhooks decide).
  - Seat claim unchanged (`handleChargeSucceeded` = current row-locked `confirmPayment`); loser branch enqueues an automatic, idempotent refund.
  - Two loser strategies: **authorize-then-capture** (money never moves for loser; void the hold) preferred; **charge-then-refund** fallback for hosted pages that charge immediately (`refund_pending → refunded`, never double-refund, never refund winner).
  - Webhook hardening: idempotency (unique `gateway_charge_id`), signature verification, retries/DLQ, at-least-once.
  - New `payments` table making "lose the seat" (`bookings.status`) and "lose the money" (`payments.refund_status`) independently queryable.
  - Failure/recon table (lost webhooks, stuck refunds, stale auths) with nightly recon job.
  - "Where checks belong" table answering task.md (UI/UI + server/server + DB/job).
  - Mapping current `confirmPayment`/`simulateFailure` → webhook-driven flow; notes this finally gives 5.2 a real mechanism.
  - Tradeoffs and a 5-step implementation recommendation.

---

## 7. Export request

**User:** `/export` then `/export transcript.md`.

**Actions:** checked opencode docs — no built-in `/export`; built-ins are `/init`, `/undo`, `/redo`, `/share`, `/help`. Since the raw session lives in opencode's SQLite store (not straight file), I reconstructed this faithful transcript into `transcript.md` (this file).

---

## Current repo state (as of this transcript)

| File | Owner | Status |
|------|-------|--------|
| `task.md` | — | spec |
| `TEST_PLAN.md` | contract | BDD plan, updated for terminal `payment_failed` |
| `VERIFICATION.md` | verification | coverage matrix + findings F1–F4 |
| `PAYMENT_RACE_CONDITION.md` | design | gateway/PCI-DSS race + refund solution |
| `transcript.md` | export | this file |
| `src/*`, `db/*`, `README.md`, `AI_USAGE.md` | impl agent | app + docs |
| `tests/booking.test.ts` | impl agent | 4 tests (all pass) |
| `tests/plan.test.ts` | verification | 15 tests; **2.2 intentionally failing (500 bug)** |

Test run: `npm test` → 19 tests, 18 pass, 1 known-bug fail (F1).