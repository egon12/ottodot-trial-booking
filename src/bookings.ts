import { pool } from "./db/pool.js";

export type BookingStatus =
  "pending_payment" | "confirmed" | "payment_failed" | "cancelled";

export class BookingError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "STUDENT_NOT_FOUND"
      | "CLASS_NOT_FOUND"
      | "CLASS_FULL"
      | "DUPLICATE_CONFIRMED"
      | "BOOKING_NOT_FOUND"
      | "BOOKING_NOT_PAYABLE",
  ) {
    super(message);
    this.name = "BookingError";
  }
}

/**
 * Creates a pending_payment booking. Does NOT reserve a seat - capacity is
 * only authoritatively checked/reserved at payment-confirmation time (see
 * handleGatewayEvent in src/payments.ts). This keeps "browsing/starting
 * checkout" cheap and side
 * effect free, and avoids having to expire abandoned pending bookings to
 * free up seats.
 */
export async function createBooking(studentId: number, trialClassId: number) {
  const student = await pool.query("select id from students where id = $1", [
    studentId,
  ]);
  if (student.rowCount === 0)
    throw new BookingError("Student not found", "STUDENT_NOT_FOUND");

  const trialClass = await pool.query(
    "select id from trial_classes where id = $1",
    [trialClassId],
  );
  if (trialClass.rowCount === 0)
    throw new BookingError("Trial class not found", "CLASS_NOT_FOUND");

  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const existingConfirmed = await client.query(
      "select id, student_id from bookings where trial_class_id = $1 and status = 'confirmed'",
      [trialClassId],
    );

    if (existingConfirmed.rowCount && existingConfirmed.rowCount >= 4) {
      throw new BookingError("The class already full booked", "CLASS_FULL");
    }

    const studentBookings = existingConfirmed.rows.filter(
      (i) => i.student_id == studentId,
    );

    if (studentBookings.length >= 1) {
      throw new BookingError(
        "Student already has a confirmed booking for this class",
        "DUPLICATE_CONFIRMED",
      );
    }

    const result = await pool.query(
      `insert into bookings (student_id, trial_class_id, status)
	    values ($1, $2, 'pending_payment')
	    returning id, student_id, trial_class_id, status, created_at`,
      [studentId, trialClassId],
    );

    await client.query("COMMIT");

    return result.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

export async function getBooking(bookingId: number) {
  const result = await pool.query(
    `select id, student_id, trial_class_id, status, created_at, updated_at from bookings where id = $1`,
    [bookingId],
  );
  return result.rows[0] ?? null;
}

/** Same as getBooking, but joined with student/class names for display in the UI. */
export async function getBookingDetail(bookingId: number) {
  const result = await pool.query(
    `select b.id, b.status, b.created_at, b.updated_at,
            s.id as student_id, s.name as student_name,
            tc.id as trial_class_id, tc.subject as class_subject, tc.starts_at as class_starts_at
     from bookings b
     join students s on s.id = b.student_id
     join trial_classes tc on tc.id = b.trial_class_id
     where b.id = $1`,
    [bookingId],
  );
  return result.rows[0] ?? null;
}

// The last-seat race handling (SELECT ... FOR UPDATE on trial_classes, the
// duplicate-confirmed guard, capacity recount, etc.) now lives in
// src/payments.ts as handleGatewayEvent, triggered by a gateway webhook
// instead of a direct call - see PAYMENT_RACE_CONDITION.md. Starting a
// payment (creating the gateway payment intent) lives there too, as
// initiatePayment.

export async function listParents() {
  const result = await pool.query(
    "select id, name, email from parents order by id",
  );
  return result.rows;
}

export async function getParentById(parentId: number) {
  const result = await pool.query(
    "select id, name, email from parents where id = $1",
    [parentId],
  );
  return result.rows[0] ?? null;
}

export async function getParentByEmail(email: string) {
  const result = await pool.query(
    "select id, name, email from parents where lower(email) = lower($1)",
    [email],
  );
  return result.rows[0] ?? null;
}

export async function listStudentsByParent(parentId: number) {
  const result = await pool.query(
    "select id, name from students where parent_id = $1 order by id",
    [parentId],
  );
  return result.rows;
}

export async function listTrialClasses() {
  const result = await pool.query(
    `select tc.id, tc.subject, tc.starts_at, tc.capacity,
            (tc.capacity - count(b.id) filter (where b.status = 'confirmed'))::int as seats_remaining
     from trial_classes tc
     left join bookings b on b.trial_class_id = tc.id
     group by tc.id
     order by tc.id`,
  );
  return result.rows;
}

export async function getRoster(trialClassId: number) {
  const trialClass = await pool.query(
    "select id, subject, starts_at, capacity from trial_classes where id = $1",
    [trialClassId],
  );
  if (trialClass.rowCount === 0)
    throw new BookingError("Trial class not found", "CLASS_NOT_FOUND");

  const roster = await pool.query(
    `select s.id as student_id, s.name as student_name, b.id as booking_id, b.status, b.updated_at
     from bookings b
     join students s on s.id = b.student_id
     where b.trial_class_id = $1 and b.status = 'confirmed'
     order by b.updated_at`,
    [trialClassId],
  );
  return { trialClass: trialClass.rows[0], roster: roster.rows };
}
