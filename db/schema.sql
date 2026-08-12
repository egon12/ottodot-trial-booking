-- Trial booking reliability: schema
-- Run with: psql "$DATABASE_URL" -f db/schema.sql

drop table if exists payments cascade;
drop table if exists bookings cascade;
drop table if exists trial_classes cascade;
drop table if exists students cascade;
drop table if exists parents cascade;

create table parents (
  id serial primary key,
  name text not null,
  email text not null unique
);

create table students (
  id serial primary key,
  parent_id integer not null references parents(id),
  name text not null
);

create table trial_classes (
  id serial primary key,
  subject text not null,
  starts_at timestamptz not null,
  capacity integer not null default 4
);

create table bookings (
  id serial primary key,
  student_id integer not null references students(id),
  trial_class_id integer not null references trial_classes(id),
  status text not null default 'pending_payment'
    check (status in ('pending_payment', 'confirmed', 'payment_failed', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Belt-and-suspenders: even if application logic has a bug or a request is
-- retried, the database itself will never allow two *confirmed* bookings
-- for the same student in the same class.
create unique index bookings_unique_confirmed_student_class
  on bookings (student_id, trial_class_id)
  where status = 'confirmed';

create index bookings_trial_class_status_idx on bookings (trial_class_id, status);

-- Gateway-aware payment record. One row per gateway charge/authorization
-- attempt; bookings.status is still the sole source of truth for whether a
-- seat counts, but payments answers the separate question of "did money
-- move, and was it refunded/voided" (see PAYMENT_RACE_CONDITION.md).
create table payments (
  id serial primary key,
  booking_id integer not null references bookings(id),
  gateway_charge_id text not null unique,
  payment_intent_id text not null,
  gateway_status text not null
    check (gateway_status in ('authorized', 'captured', 'succeeded', 'failed', 'canceled')),
  refund_status text not null default 'none'
    check (refund_status in ('none', 'refund_pending', 'refunded', 'refund_failed', 'voided')),
  refund_id text unique,
  amount_cents integer not null default 5000,
  reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index payments_booking_id_idx on payments (booking_id);
