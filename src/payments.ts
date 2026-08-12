import type { PoolClient } from "pg";
import { BookingError } from "./bookings.js";
import { pool } from "./db/pool.js";
import { getGateway } from "./gateway/index.js";
import type { GatewayEvent, PaymentGateway } from "./gateway/types.js";

export type PaymentOutcome = { status: "confirmed" } | { status: "payment_failed"; reason: string };

const DEFAULT_AMOUNT_CENTS = 5000;

/**
 * Starts a payment: validates the booking is payable, then asks the gateway
 * to create a payment intent (charge-immediately or authorize, depending on
 * the adapter). Returns the redirect the frontend would send the parent to;
 * does NOT touch booking/seat state - that only happens once the gateway's
 * webhook arrives (handleGatewayEvent).
 */
export async function initiatePayment(
  bookingId: number,
  options: { forceDecline?: boolean } = {},
  gateway: PaymentGateway = getGateway(),
) {
  const bookingResult = await pool.query("select id, status from bookings where id = $1", [bookingId]);
  const booking = bookingResult.rows[0];
  if (!booking) throw new BookingError("Booking not found", "BOOKING_NOT_FOUND");
  if (booking.status !== "pending_payment") {
    throw new BookingError(`Booking is not payable (status: ${booking.status})`, "BOOKING_NOT_PAYABLE");
  }
  return gateway.createPaymentIntent(bookingId, DEFAULT_AMOUNT_CENTS, { forceDecline: options.forceDecline });
}

/**
 * Entry point for every gateway webhook, whichever adapter is configured.
 * This is the only place that touches bookings/payments state in response
 * to gateway events - the webhook route (src/app.ts) just verifies the
 * signature and hands the parsed event here.
 */
export async function handleGatewayEvent(
  event: GatewayEvent,
  gateway: PaymentGateway = getGateway(),
): Promise<PaymentOutcome | { status: "ok" }> {
  switch (event.type) {
    case "charge.succeeded":
    case "charge.authorized":
      return claimSeatOrReject(event, gateway);
    case "charge.failed":
      return recordDeclinedCharge(event);
    case "refund.succeeded":
    case "refund.failed":
      return recordRefundResult(event);
    case "capture.succeeded":
      return recordCaptureResult(event);
  }
}

/**
 * The core last-seat race handling, ported from the original in-house
 * confirmPayment - the transaction shape and lock order are unchanged (see
 * PAYMENT_RACE_CONDITION.md #3). What's new: the trigger is a gateway event
 * instead of a direct call, results are keyed by gateway_charge_id for
 * webhook idempotency, and the loser branch settles money (refund or void)
 * instead of just recording a failure.
 */
async function claimSeatOrReject(
  event: Extract<GatewayEvent, { type: "charge.succeeded" | "charge.authorized" }>,
  gateway: PaymentGateway,
): Promise<PaymentOutcome> {
  const isAuth = event.type === "charge.authorized";
  const client: PoolClient = await pool.connect();
  try {
    await client.query("begin");

    // Idempotency backstop: gateways deliver at-least-once. A replayed event
    // for a charge we've already resolved is a no-op, not a double-confirm.
    const existing = await client.query("select booking_id from payments where gateway_charge_id = $1", [
      event.chargeId,
    ]);
    if (existing.rowCount && existing.rowCount > 0) {
      const bookingRow = await client.query("select status from bookings where id = $1", [
        existing.rows[0].booking_id,
      ]);
      await client.query("commit");
      return bookingRow.rows[0].status === "confirmed"
        ? { status: "confirmed" }
        : { status: "payment_failed", reason: "already_resolved" };
    }

    const bookingResult = await client.query(
      "select id, student_id, trial_class_id, status from bookings where id = $1 for update",
      [event.bookingId],
    );
    const booking = bookingResult.rows[0];
    if (!booking) throw new BookingError("Booking not found", "BOOKING_NOT_FOUND");
    if (booking.status !== "pending_payment") {
      throw new BookingError(`Booking is not payable (status: ${booking.status})`, "BOOKING_NOT_PAYABLE");
    }

    // Lock the class row so concurrent claims for this class serialize.
    const classResult = await client.query(
      "select id, capacity from trial_classes where id = $1 for update",
      [booking.trial_class_id],
    );
    const trialClass = classResult.rows[0];

    const duplicateResult = await client.query(
      "select id from bookings where student_id = $1 and trial_class_id = $2 and status = 'confirmed' and id != $3",
      [booking.student_id, booking.trial_class_id, booking.id],
    );
    const isDuplicate = !!(duplicateResult.rowCount && duplicateResult.rowCount > 0);

    const countResult = await client.query(
      "select count(*)::int as confirmed_count from bookings where trial_class_id = $1 and status = 'confirmed'",
      [booking.trial_class_id],
    );
    const confirmedCount: number = countResult.rows[0].confirmed_count;
    const isFull = confirmedCount >= trialClass.capacity;

    const rejectReason = isDuplicate ? "duplicate_confirmed" : isFull ? "seat_lost" : null;

    if (rejectReason) {
      await client.query(
        `insert into payments (booking_id, gateway_charge_id, payment_intent_id, gateway_status, amount_cents, reason)
         values ($1, $2, $3, $4, $5, $6)`,
        [booking.id, event.chargeId, event.paymentIntentId, isAuth ? "authorized" : "succeeded", event.amountCents, rejectReason],
      );
      await client.query("update bookings set status = 'payment_failed', updated_at = now() where id = $1", [
        booking.id,
      ]);
      await client.query("commit");

      // The loser's money either never moved (auth hold - just release it) or
      // was genuinely charged (hosted checkout - refund it). Never refund a
      // winner: this branch only runs when the seat claim was rejected.
      if (isAuth) {
        await gateway.void(event.paymentIntentId);
        await pool.query(
          "update payments set refund_status = 'voided', updated_at = now() where payment_intent_id = $1",
          [event.paymentIntentId],
        );
      } else {
        // Durable first: commit refund_pending before calling the gateway so
        // a crash here still leaves a recoverable trail (processPendingRefunds).
        await pool.query(
          "update payments set refund_status = 'refund_pending', updated_at = now() where payment_intent_id = $1",
          [event.paymentIntentId],
        );
        await processRefund(event.paymentIntentId, gateway);
      }

      return { status: "payment_failed", reason: rejectReason };
    }

    await client.query(
      `insert into payments (booking_id, gateway_charge_id, payment_intent_id, gateway_status, amount_cents)
       values ($1, $2, $3, $4, $5)`,
      [booking.id, event.chargeId, event.paymentIntentId, isAuth ? "authorized" : "succeeded", event.amountCents],
    );
    await client.query("update bookings set status = 'confirmed', updated_at = now() where id = $1", [booking.id]);
    await client.query("commit");

    // Winner: capture the hold now that the seat is genuinely theirs.
    if (isAuth) {
      await gateway.capture(event.paymentIntentId);
      await pool.query(
        "update payments set gateway_status = 'captured', updated_at = now() where payment_intent_id = $1",
        [event.paymentIntentId],
      );
    }

    return { status: "confirmed" };
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

async function recordDeclinedCharge(
  event: Extract<GatewayEvent, { type: "charge.failed" }>,
): Promise<PaymentOutcome> {
  const client: PoolClient = await pool.connect();
  try {
    await client.query("begin");

    const existing = await client.query("select id from payments where gateway_charge_id = $1", [event.chargeId]);
    if (existing.rowCount && existing.rowCount > 0) {
      await client.query("commit");
      return { status: "payment_failed", reason: "declined" };
    }

    const bookingResult = await client.query("select id, status from bookings where id = $1 for update", [
      event.bookingId,
    ]);
    const booking = bookingResult.rows[0];
    if (!booking) throw new BookingError("Booking not found", "BOOKING_NOT_FOUND");
    if (booking.status !== "pending_payment") {
      throw new BookingError(`Booking is not payable (status: ${booking.status})`, "BOOKING_NOT_PAYABLE");
    }

    await client.query(
      `insert into payments (booking_id, gateway_charge_id, payment_intent_id, gateway_status, amount_cents, reason)
       values ($1, $2, $3, 'failed', $4, 'declined')`,
      [booking.id, event.chargeId, event.paymentIntentId, event.amountCents],
    );
    await client.query("update bookings set status = 'payment_failed', updated_at = now() where id = $1", [
      booking.id,
    ]);
    await client.query("commit");
    return { status: "payment_failed", reason: "declined" };
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

async function recordRefundResult(
  event: Extract<GatewayEvent, { type: "refund.succeeded" | "refund.failed" }>,
): Promise<{ status: "ok" }> {
  const refundStatus = event.type === "refund.succeeded" ? "refunded" : "refund_failed";
  await pool.query(
    "update payments set refund_status = $1, refund_id = $2, updated_at = now() where payment_intent_id = $3",
    [refundStatus, event.refundId, event.paymentIntentId],
  );
  return { status: "ok" };
}

async function recordCaptureResult(
  event: Extract<GatewayEvent, { type: "capture.succeeded" }>,
): Promise<{ status: "ok" }> {
  await pool.query(
    "update payments set gateway_status = 'captured', updated_at = now() where payment_intent_id = $1",
    [event.paymentIntentId],
  );
  return { status: "ok" };
}

/**
 * Calls the gateway to refund a specific payment intent, keyed by a stable
 * idempotency key so a retry (e.g. from processPendingRefunds after a crash)
 * never double-refunds.
 */
export async function processRefund(paymentIntentId: string, gateway: PaymentGateway = getGateway()) {
  const idempotencyKey = `refund:${paymentIntentId}`;
  const result = await gateway.refund(paymentIntentId, idempotencyKey);
  await pool.query(
    "update payments set refund_status = 'refunded', refund_id = $1, updated_at = now() where payment_intent_id = $2",
    [result.refundId, paymentIntentId],
  );
  return result;
}

/**
 * Convenience wrapper used by the synchronous /pay routes: starts a payment
 * and immediately simulates the parent completing the hosted checkout page,
 * then processes the resulting webhook in-process. This is the "instant
 * demo" shortcut - a real integration would return the redirectUrl from
 * initiatePayment to the client and let the async webhook (POST
 * /api/gateway/webhook, see src/app.ts) settle the booking later. Both
 * paths run through the exact same handleGatewayEvent logic.
 */
export async function payAndSettle(
  bookingId: number,
  options: { forceDecline?: boolean } = {},
  gateway: PaymentGateway = getGateway(),
): Promise<PaymentOutcome> {
  const { paymentIntentId } = await initiatePayment(bookingId, options, gateway);
  const event = await gateway.completeCheckout(paymentIntentId);
  const result = await handleGatewayEvent(event, gateway);
  if (result.status === "ok") {
    throw new Error(`payAndSettle received a non-charge event unexpectedly: ${event.type}`);
  }
  return result;
}

/** Recovery path for refunds left at refund_pending by a crash mid-flow. */
export async function processPendingRefunds(gateway: PaymentGateway = getGateway()) {
  const pending = await pool.query("select payment_intent_id from payments where refund_status = 'refund_pending'");
  for (const row of pending.rows) {
    await processRefund(row.payment_intent_id, gateway);
  }
}
