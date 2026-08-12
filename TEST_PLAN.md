# Test Plan: Trial Booking System

BDD-style test plan for the trial booking feature described in `task.md`.
No code here — each scenario maps to an acceptance criterion a test should verify.

## Conventions

- **Given** sets up preconditions (seed data / system state).
- **When** describes the action under test.
- **Then** asserts the observable outcome.
- Each scenario is a single, executable acceptance test.
- Confirmed capacity is hard-capped at **4** students per trial class.

---

## 1. Booking a Trial Class (Happy Path)

### Scenario 1.1: Parent books an available seat
- **Given** a class with 2 confirmed students (capacity 4)
- **And** the parent has a child registered in the system
- **When** the parent selects the class and submits a booking
- **And** the mock payment succeeds
- **Then** the booking status is `confirmed`
- **And** the class roster shows the child
- **And** the confirmed seat count for the class increments by 1

### Scenario 1.2: Payment flow is visible to the user
- **Given** a parent has started a booking for an available class
- **When** the parent reaches the payment step
- **And** a payment result is recorded
- **Then** the parent can see a booking status (`pending_payment`, `confirmed`, `payment_failed`, etc.)
- **And** the status shown matches the recorded payment result

---

## 2. Duplicate Bookings

### Scenario 2.1: Same child, same class, second booking rejected
- **Given** a child already has a `confirmed` booking for a class
- **When** the parent submits a second booking for the same child and class
- **And** payment succeeds
- **Then** the second booking is **not** confirmed
- **And** no duplicate roster entry is created
- **And** the child keeps their single seat

### Scenario 2.2: Duplicate attempt during payment (same child + class)
- **Given** a child already has a `confirmed` booking for a class
- **When** a second booking attempt for the same child and class reaches payment
- **Then** the attempt is rejected either at submission or before/at confirmation
- **And** the rejected attempt does not consume a seat

### Scenario 2.3: Same child in different classes is allowed
- **Given** a child has a `confirmed` booking in class X
- **When** the parent books the same child into class Y (different class)
- **Then** the booking for class Y is allowed and confirmed

---

## 3. Overbooking (Capacity Cap of 4)

### Scenario 3.1: Booking the 4th seat succeeds
- **Given** a class with exactly 3 confirmed students (capacity 4)
- **When** a new parent submits a booking and payment succeeds
- **Then** the booking is `confirmed`
- **And** the roster shows 4 confirmed students

### Scenario 3.2: Booking when full is rejected
- **Given** a class with 4 confirmed students (at capacity)
- **When** a new parent submits a booking (even if payment could be attempted)
- **Then** the booking is **not** confirmed
- **And** the bulk of the class remains 4 students
- **And** a clear "class is full" outcome is returned

### Scenario 3.3: Payment is not collected/reconciled when class is full
- **Given** a class at capacity
- **When** a booking is submitted and payment is attempted anyway
- **Then** the child is never added to the confirmed roster
- **And** the booking ends in a terminal, non-confirmed state (e.g. `cancelled` or `payment_failed`)

---

## 4. Payment Failure

### Scenario 4.1: Failed payment does not confirm the seat
- **Given** an available class
- **When** a parent submits a booking
- **And** the mock payment returns a failure
- **Then** the booking status is `payment_failed` (or equivalent)
- **And** the child is **not** added to the confirmed roster
- **And** the seat remains available to other parents

### Scenario 4.2: Recovered booking after payment failure
- **Given** a booking that ended in `payment_failed`
- **When** the parent starts a new booking for the same child and class (recovery path)
- **And** the payment succeeds
- **Then** the new booking transitions to `confirmed`
- **And** the child appears in the roster exactly once (per confirmed booking)
- **And** the seat count accounts for only the confirmed seat
- **Note (verified against implementation):** `payment_failed` is treated as a **terminal** state —
  retrying payment on the *same* booking is rejected (`BOOKING_NOT_PAYABLE`), so recovery is via a new booking.

### Scenario 4.3: Failed payment releases a previously-held last seat
- **Given** a class with 3 confirmed students (1 seat left)
- **When** the last seat is held by a pending booking
- **And** that booking's payment fails
- **Then** the class still shows 1 seat available
- **And** another parent can successfully book the last seat afterward

---

## 5. Last-Seat Race (Required Scenario)

### Scenario 5.1: Only one of two racing users gets the last seat
- **Given** a class with 3 confirmed students (1 seat left = last seat)
- **And** User A selects the last available slot and moves to payment (status `pending_payment`)
- **When** User B selects the same slot and completes payment first
- **Then** User B's booking arrives `confirmed` and takes the last seat
- **And** the class is now at capacity (4)
- **When** User A then tries to complete payment
- **Then** User A's booking is **not** confirmed
- **And** the class roster has exactly one occupant of the last seat (User B)
- **And** at most one confirmed booking exists for the last seat

### Scenario 5.2: Last seat remains if the winner's payment ultimately fails
- **Given** a racing scenario where B confirms the last seat
- **When** B's confirmation is later rolled back (e.g. payment voids/reverses)
- **Then** the seat is released
- **And** A (still in a pending message) may compete again with `5.1` invariants

### Scenario 5.3: Concurrency under simultaneous submissions
- **Given** a class with 3 confirmed students
- **When** many simultaneous booking+payment attempts are issued for the last seat
- **Then** exactly one confirmed booking results
- **And** all other attempts end in a non-confirmed terminal state or are rejected
- **And** the roster never exceeds 4

---

## 6. Admin / Roster View

### Scenario 6.1: Admin sees roster and statuses
- **Given** a class containing confirmed and non-confirmed bookings
- **When** an admin/teacher requests the roster
- **Then** the response lists each child with their booking status
- **And** only confirmed children appear in the seat count

### Scenario 6.2: Roster reflects capacity
- **Given** a class with N confirmed students
- **When** the roster is requested
- **Then** the response reports capacity (4) and the confirmed count (N)
- **And** it correctly indicates whether the class is full

---

## 7. Data Integrity & Invariants (cross-cutting)

### Scenario 7.1: Invariant — never more than 4 confirmed
- **Given** any sequence of successful booking operations
- **Then** no class ever has more than 4 confirmed students

### Scenario 7.2: Invariant — unique confirmed booking per child+class
- **Given** any sequence of booking operations
- **Then** no child ever holds more than one confirmed booking in the same class

### Scenario 7.3: Invariant — confirmed implies payment reconciled
- **Given** any confirmed booking
- **Then** there exists a successful payment attempt (or recorded result) for that booking
- **And** a `confirmed` roster entry never originates from a failed payment

### Scenario 7.4: Status transitions are valid
- **When** a booking changes status
- **Then** the transition follows a defined state machine, e.g.:
  - `pending_payment -> confirmed` (only if a seat is atomically available)
- `pending_payment -> payment_failed` (payment declined)
- `payment_failed -> cancelled` (terminal decision, voluntary) — no retry on same booking
- any non-confirmed state except `confirmed` -> `cancelled` (voluntary or expiry)
  - no transition from `confirmed` without an explicit rollback/void operation

---

## 8. Seed Data Verification

### Scenario 8.1: Provided seed data is present and usable
- **Given** the documented seed/setup steps are followed
- **Then** the system runs with at least:
  - a class with available seats
  - a class with exactly 3 confirmed students (one last seat)
  - a child who can be used to demonstrate a duplicate booking attempt
  - a payment configuration that can be forced to fail

### Scenario 8.2: One command repeatability
- **Given** a fresh environment
- **When** the documented setup steps are run
- **Then** scenarios `1–7` can be exercised without manual configuration

---

## Suggested Test Mapping (TDD perspective)

If implementing, map each scenario to a concrete test layer:

| Scenario(s)      | Layer                        |
|------------------|------------------------------|
| 1, 2, 3, 4       | Unit tests on booking service / state machine |
| 5 (race)         | Server/DB-level concurrency test (e.g. two threads, forced lock conflict) |
| 6                | API / integration test for roster endpoint |
| 7                | Model/invariant tests + DB constraints |
| 8                | Seeding / setup script check |