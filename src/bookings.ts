import type { PoolClient } from "pg";
import { pool } from "./db/pool.js";

export type BookingStatus = "pending_payment" | "confirmed" | "payment_failed" | "cancelled";

export class BookingError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "STUDENT_NOT_FOUND"
      | "CLASS_NOT_FOUND"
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
 * confirmPayment). This keeps "browsing/starting checkout" cheap and side
 * effect free, and avoids having to expire abandoned pending bookings to
 * free up seats.
 */
export async function createBooking(studentId: number, trialClassId: number) {
  const student = await pool.query("select id from students where id = $1", [studentId]);
  if (student.rowCount === 0) throw new BookingError("Student not found", "STUDENT_NOT_FOUND");

  const trialClass = await pool.query("select id from trial_classes where id = $1", [trialClassId]);
  if (trialClass.rowCount === 0) throw new BookingError("Trial class not found", "CLASS_NOT_FOUND");

  const existingConfirmed = await pool.query(
    "select id from bookings where student_id = $1 and trial_class_id = $2 and status = 'confirmed'",
    [studentId, trialClassId],
  );
  if (existingConfirmed.rowCount && existingConfirmed.rowCount > 0) {
    throw new BookingError("Student already has a confirmed booking for this class", "DUPLICATE_CONFIRMED");
  }

  const result = await pool.query(
    `insert into bookings (student_id, trial_class_id, status)
     values ($1, $2, 'pending_payment')
     returning id, student_id, trial_class_id, status, created_at`,
    [studentId, trialClassId],
  );
  return result.rows[0];
}

export async function getBooking(bookingId: number) {
  const result = await pool.query(
    `select id, student_id, trial_class_id, status, created_at, updated_at from bookings where id = $1`,
    [bookingId],
  );
  return result.rows[0] ?? null;
}

/**
 * The core last-seat race handling.
 *
 * `SELECT ... FOR UPDATE` on the trial_classes row means concurrent calls to
 * confirmPayment for the SAME class serialize on that row lock: the second
 * transaction blocks until the first commits/rolls back, then re-reads the
 * confirmed count with the first transaction's effects already visible. So
 * of two concurrent "last seat" payment confirmations, only one can ever
 * observe count < capacity and confirm; the other deterministically sees the
 * class full and fails with payment_failed / seat_lost.
 *
 * The unique partial index on bookings(student_id, trial_class_id) WHERE
 * status = 'confirmed' is a second, independent guard against duplicate
 * confirmed rows (e.g. a retried request), enforced by Postgres itself.
 */
export async function confirmPayment(bookingId: number, options: { simulateFailure?: boolean } = {}) {
  const client: PoolClient = await pool.connect();
  try {
    await client.query("begin");

    const bookingResult = await client.query(
      "select id, student_id, trial_class_id, status from bookings where id = $1 for update",
      [bookingId],
    );
    const booking = bookingResult.rows[0];
    if (!booking) throw new BookingError("Booking not found", "BOOKING_NOT_FOUND");
    if (booking.status !== "pending_payment") {
      throw new BookingError(`Booking is not payable (status: ${booking.status})`, "BOOKING_NOT_PAYABLE");
    }

    // Lock the class row so concurrent confirmations for this class serialize.
    const classResult = await client.query(
      "select id, capacity from trial_classes where id = $1 for update",
      [booking.trial_class_id],
    );
    const trialClass = classResult.rows[0];

    const countResult = await client.query(
      "select count(*)::int as confirmed_count from bookings where trial_class_id = $1 and status = 'confirmed'",
      [booking.trial_class_id],
    );
    const confirmedCount: number = countResult.rows[0].confirmed_count;

    if (confirmedCount >= trialClass.capacity) {
      await client.query(
        "insert into payment_attempts (booking_id, status, reason) values ($1, 'failed', 'seat_lost')",
        [bookingId],
      );
      await client.query("update bookings set status = 'payment_failed', updated_at = now() where id = $1", [
        bookingId,
      ]);
      await client.query("commit");
      return { status: "payment_failed", reason: "seat_lost" } as const;
    }

    if (options.simulateFailure) {
      await client.query(
        "insert into payment_attempts (booking_id, status, reason) values ($1, 'failed', 'simulated_failure')",
        [bookingId],
      );
      await client.query("update bookings set status = 'payment_failed', updated_at = now() where id = $1", [
        bookingId,
      ]);
      await client.query("commit");
      return { status: "payment_failed", reason: "simulated_failure" } as const;
    }

    await client.query("insert into payment_attempts (booking_id, status) values ($1, 'succeeded')", [bookingId]);
    await client.query("update bookings set status = 'confirmed', updated_at = now() where id = $1", [bookingId]);
    await client.query("commit");
    return { status: "confirmed" } as const;
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

export async function listTrialClasses() {
  const result = await pool.query(
    `select tc.id, tc.subject, tc.starts_at, tc.capacity,
            tc.capacity - count(b.id) filter (where b.status = 'confirmed') as seats_remaining
     from trial_classes tc
     left join bookings b on b.trial_class_id = tc.id
     group by tc.id
     order by tc.id`,
  );
  return result.rows;
}

export async function getRoster(trialClassId: number) {
  const trialClass = await pool.query("select id, subject, starts_at, capacity from trial_classes where id = $1", [
    trialClassId,
  ]);
  if (trialClass.rowCount === 0) throw new BookingError("Trial class not found", "CLASS_NOT_FOUND");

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
