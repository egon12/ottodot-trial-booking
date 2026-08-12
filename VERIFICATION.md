# Verification: TEST_PLAN.md vs Current Test Suite

Status: **second pass** — a full test-suite run was added (`tests/plan.test.ts`)
alongside `tests/booking.test.ts`.

Purpose: map every acceptance scenario in `TEST_PLAN.md` to observable coverage,
and record open findings the implementation agent must resolve.

## Legend

| Mark | Meaning |
|------|---------|
| ✅ PASS | Covered by a passing test |
| 🔴 FAIL | Covered by a test that fails — this is a known defect or contract gap |
| ⚠️ PARTIAL | Half-proven; the rest only implied |
| ❌ MISSING | No test asserts this |
| ➡️ OUT | Not a code test, but my job to verify periodically |

## Run status

`npm test` → **19 tests, 18 pass, 1 known-bug fail (2.2)**.

## Seed data reference (db/seed.sql)

| Class | id | Confirmed | Seats left | Notes |
|-------|----|-----------|-----------|-------|
| Intro to Science | 1 | 0 | 4 | open; also holds the `simulateFailure` demo booking (id 9) |
| Trial Math | 2 | 3 | 1 | last-seat race class |
| Full Science Class | 3 | 4 | 0 | overbooking / capacity test class |

Demo hooks: student 2 + class 2 is already `confirmed` (duplicate demo).
Booking id 9 (student 3, class 1) is `pending_payment` (failure demo).

## Scenario coverage matrix

### 1. Booking a Trial Class (Happy Path)

| Scenario | Status | Where |
|----------|--------|-------|
| 1.1 Parent books an available seat & gets confirmed | ✅ | `plan.test.ts` "1.1 confirms a fresh booking..." |
| 1.2 Status visible after submission | ✅ | `plan.test.ts` "1.2 booking status is visible..." |

### 2. Duplicate Bookings

| Scenario | Status | Where |
|----------|--------|-------|
| 2.1 Same child + class, second booking rejected | ✅ | `booking.test.ts` duplicate-confirmed test (409) |
| 2.2 Duplicate attempt survives to payment | 🔴 | `plan.test.ts` "2.2 KNOWN BUG..." — **fails: 500** |
| 2.3 Same child in different classes allowed | ✅ | `plan.test.ts` "2.3 same child may book different classes" |

### 3. Overbooking (Capacity 4)

| Scenario | Status | Where |
|----------|--------|-------|
| 3.1 Booking the 4th (last) seat succeeds | ✅ | `plan.test.ts` "3.1 booking the 4th (last) seat..." |
| 3.2 Booking when full is rejected | ✅ | `booking.test.ts` overbooking test (`seat_lost`) |
| 3.3 No *paid* attempt recorded when full | ✅ | `plan.test.ts` "3.3 a seat_lost payment failure records..." |

### 4. Payment Failure

| Scenario | Status | Where |
|----------|--------|-------|
| 4.1 Failed payment never confirms | ✅ | `booking.test.ts` payment-failure test |
| 4.2 Recovery after payment failure | ✅ | `plan.test.ts` "4.2 payment_failed is terminal..." (contract updated in TEST_PLAN 4.2) |
| 4.3 Failed payment releases the seat | ✅ | `plan.test.ts` "4.3 a failed payment releases..." |

### 5. Last-Seat Race

| Scenario | Status | Where |
|----------|--------|-------|
| 5.1 At most one of two racers confirmed | ✅ | `booking.test.ts` last-seat race test (2 concurrent) |
| 5.2 Seat released if winner's payment later reverses | ❌ | **No void/reversal flow exists** — product gap, not a test gap |
| 5.3 N concurrent attempts, exactly one confirmed | ✅ | `plan.test.ts` "5.3 with three concurrent payers..." |

### 6. Admin / Roster View

| Scenario | Status | Where |
|----------|--------|-------|
| 6.1 Roster lists confirmed children with statuses | ✅ | `plan.test.ts` "6.1 roster lists only confirmed children..." |
| 6.2 Capacity & seats-remaining reported | ✅ | `plan.test.ts` "6.2 list endpoint reports seats_remaining..." (see API wart #2) |

### 7. Data Integrity & Invariants

| Scenario | Status | Where |
|----------|--------|-------|
| 7.1 Never more than 4 confirmed | ✅ | `plan.test.ts` "7.1 never more than four confirmed..." |
| 7.2 Unique confirmed per child+class (API + DB) | ✅ | `plan.test.ts` "7.2 the database itself rejects..." + 2.1 API test |
| 7.3 `confirmed` implies a `succeeded` payment attempt | ✅ | `plan.test.ts` "7.3 every confirmed booking has..." |
| 7.4 Valid status transitions | ✅ | `plan.test.ts` "7.4 paying an already-confirmed booking..." + 4.2 non-retryable check |

### 8. Seed Data & Setup

| Scenario | Status | Where |
|----------|--------|-------|
| 8.1 Seed contains all required cases | ✅ | All tests reuse the seed hooks |
| 8.2 One-command repeatability | ➡️ OUT | `npm run db:setup` + `npm test`; I'll confirm fresh-env startup in my next pass |

## Tally

- ✅: **15**
- 🔴: **1** (2.2 — duplicate at payment → 500)
- ⚠️: **0**
- ❌: **1** (5.2 — no reversal feature)
- ➡️ OUT: **1** (8.2)

## Open findings (for the implementation agent)

### 🔴 F1 — 2.2: duplicate pending booking crashes with 500
Second `pay` on a duplicate pending booking (same child+class) trips the unique
partial index; the constraint violation escapes as an unhandled **500** instead of a
graceful result. Fix options (their call):
1. Reject the 2nd `createBooking` while a `pending_payment` already exists for that child+class, or
2. In `confirmPayment`, catch the duplicate-key violation and return `payment_failed`/`409` like the `seat_lost` path.
The regression test is already written and **intentionally left failing**.

### 🟡 F2 — API wart: `seats_remaining` serializes as a string
`capacity - count(*)` returns `bigint` in Postgres → `seats_remaining: "4"` in JSON.
Tests cast with `Number(...)` to stay green. Recommend `select ... ::int` (or `.astype`) in
`listTrialClasses`. Not a correctness bug, but a sloppy public API.

### 🟡 F3 — Design decision to sign off: `payment_failed` is terminal
The implementation rejects re-paying a `payment_failed` booking (`BOOKING_NOT_PAYABLE`).
TEST_PLAN 4.2/7.4 were updated to match. Confirm this is the intended product behavior,
or request retryability explicitly.

### ❌ F4 — 5.2: no reversal/void flow
There is no way to void a `confirmed` booking. My TEST_PLAN 5.2 stays **missing**.
Adding a `confirmed -> cancelled` (void) transition with seat release is a feature, not a test —
recommend the agent deliberately document it as a "did not build" on the README.

## What I will verify outside the test runner

- 8.2 fresh-env startup (`db:setup` then `npm test`).
- Manual black-box run of every scenario against the live server via curl once F1 is resolved.