-- Trial booking reliability: seed data
-- Run with: psql "$DATABASE_URL" -f db/seed.sql
-- Assumes schema.sql has already been applied (it truncates via drop/create).

insert into parents (name, email) values
  ('Alice Tan', 'alice@example.com'),
  ('Budi Santoso', 'budi@example.com');

insert into students (parent_id, name) values
  (1, 'Chandra Tan'),      -- id 1, Alice's kid
  (1, 'Dewi Tan'),         -- id 2, Alice's other kid
  (2, 'Eka Santoso'),      -- id 3, Budi's kid
  (2, 'Fajar Santoso'),    -- id 4, Budi's other kid
  (1, 'Kwik Tan');         -- id 5, Alice's other kid

insert into trial_classes (subject, starts_at, capacity) values
  ('Intro to Science', now() + interval '2 days', 4),   -- id 1: plenty of open seats
  ('Trial Math', now() + interval '3 days', 4),         -- id 2: exactly 3 confirmed, 1 seat left (for the race demo)
  ('Full Science Class', now() + interval '1 day', 4);  -- id 3: already full (4 confirmed)

-- Class 1 (Intro to Science): one open booking, nothing confirmed yet -> 4 seats open
insert into bookings (student_id, trial_class_id, status) values
  (1, 1, 'pending_payment');

-- Class 2 (Trial Math): 3 confirmed students -> exactly 1 seat left.
-- Used to demonstrate the last-seat race scenario.
insert into bookings (student_id, trial_class_id, status) values
  (2, 2, 'confirmed'),
  (3, 2, 'confirmed'),
  (4, 2, 'confirmed');
insert into payments (booking_id, gateway_charge_id, payment_intent_id, gateway_status)
  select id, 'seed_charge_' || id, 'seed_pi_' || id, 'succeeded' from bookings where trial_class_id = 2 and status = 'confirmed';

-- Class 3 (Full Science Class): 4 confirmed students -> full, demonstrates overbooking rejection.
insert into bookings (student_id, trial_class_id, status) values
  (1, 3, 'confirmed'),
  (2, 3, 'confirmed'),
  (3, 3, 'confirmed'),
  (4, 3, 'confirmed');
insert into payments (booking_id, gateway_charge_id, payment_intent_id, gateway_status)
  select id, 'seed_charge_' || id, 'seed_pi_' || id, 'succeeded' from bookings where trial_class_id = 3 and status = 'confirmed';

-- Duplicate-booking demo: student 2 already confirmed in class 2 (above).
-- Attempting POST /api/bookings {studentId: 2, trialClassId: 2} again should be rejected.

-- Declined-at-gateway demo: a pending booking for class 1, used with
-- POST /api/bookings/9/pay {simulateFailure: true} (forces the mock gateway
-- to fire charge.failed instead of charge.succeeded/authorized).
insert into bookings (student_id, trial_class_id, status) values
  (3, 1, 'pending_payment');
