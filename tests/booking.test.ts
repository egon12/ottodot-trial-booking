import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { pool } from "../src/db/pool.js";
import { createAuthorizeCaptureGateway } from "../src/gateway/authorizeCaptureGateway.js";
import { createHostedCheckoutGateway } from "../src/gateway/hostedCheckoutGateway.js";
import { _setGatewayForTesting } from "../src/gateway/index.js";
import { resetDb } from "./helpers.js";

const app = createApp();

beforeEach(async () => {
  await resetDb();
});

afterEach(() => {
  _setGatewayForTesting(null);
});

afterAll(async () => {
  await pool.end();
});

describe("duplicate confirmed bookings", () => {
  it("rejects a second booking attempt for a student already confirmed in the class", async () => {
    // Seed: student 2 is already confirmed in class 2 (Trial Math).
    const res = await request(app).post("/api/bookings").send({ studentId: 2, trialClassId: 2 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("DUPLICATE_CONFIRMED");
  });
});

describe("overbooking beyond capacity", () => {
  it("fails payment for a booking on an already-full class", async () => {
    // Seed: class 3 (Full Science Class) already has 4/4 confirmed.
    // Insert a 5th pending booking directly (bypassing the create-time duplicate
    // check by using a fresh student) to exercise the payment-time capacity guard.
    const student = await pool.query("insert into students (parent_id, name) values (1, 'Extra Kid') returning id");
    const studentId = student.rows[0].id;
    const booking = await request(app).post("/api/bookings").send({ studentId, trialClassId: 3 });
    expect(booking.status).toBe(201);

    const pay = await request(app).post(`/api/bookings/${booking.body.id}/pay`).send({});
    expect(pay.body.status).toBe("payment_failed");
    expect(pay.body.reason).toBe("seat_lost");

    const roster = await request(app).get("/api/trial-classes/3/roster");
    expect(roster.body.roster.length).toBe(4);
  });
});

describe("payment failure", () => {
  it("marks booking as payment_failed and keeps it off the roster", async () => {
    // Seed: booking 9 is a pending booking for class 1, used for the failure demo.
    const pay = await request(app).post("/api/bookings/9/pay").send({ simulateFailure: true });
    expect(pay.body.status).toBe("payment_failed");
    expect(pay.body.reason).toBe("declined");

    const booking = await request(app).get("/api/bookings/9");
    expect(booking.body.status).toBe("payment_failed");

    const roster = await request(app).get("/api/trial-classes/1/roster");
    expect(roster.body.roster.find((r: any) => r.booking_id === 9)).toBeUndefined();
  });
});

describe.each([
  ["hosted_checkout (charge-then-refund)", createHostedCheckoutGateway],
  ["authorize_capture (authorize-then-void)", createAuthorizeCaptureGateway],
])("last-seat race condition - %s", (_label, makeGateway) => {
  beforeEach(() => {
    _setGatewayForTesting(makeGateway());
  });

  it("confirms at most one of two concurrent payment attempts for the final seat", async () => {
    // Seed class 2 has 3/4 confirmed (1 seat left). Create two pending
    // bookings, for two different students, both targeting that last seat.
    const s1 = await pool.query("insert into students (parent_id, name) values (1, 'Racer A') returning id");
    const s2 = await pool.query("insert into students (parent_id, name) values (2, 'Racer B') returning id");

    const bookingA = await request(app).post("/api/bookings").send({ studentId: s1.rows[0].id, trialClassId: 2 });
    const bookingB = await request(app).post("/api/bookings").send({ studentId: s2.rows[0].id, trialClassId: 2 });
    expect(bookingA.status).toBe(201);
    expect(bookingB.status).toBe(201);

    // Fire both payment confirmations concurrently - this is the required
    // "User A / User B race for the last seat" scenario.
    const [resultA, resultB] = await Promise.all([
      request(app).post(`/api/bookings/${bookingA.body.id}/pay`).send({}),
      request(app).post(`/api/bookings/${bookingB.body.id}/pay`).send({}),
    ]);

    const statuses = [resultA.body.status, resultB.body.status].sort();
    expect(statuses).toEqual(["confirmed", "payment_failed"]);

    const roster = await request(app).get("/api/trial-classes/2/roster");
    expect(roster.body.roster.length).toBe(4); // capacity, never exceeded

    // The loser's money is settled: refunded (hosted checkout) or the auth
    // hold released (authorize/capture) - either way, never left dangling.
    const loserId = resultA.body.status === "payment_failed" ? bookingA.body.id : bookingB.body.id;
    const loserPayment = await pool.query("select refund_status from payments where booking_id = $1", [loserId]);
    expect(["refunded", "voided"]).toContain(loserPayment.rows[0].refund_status);
  });
});

describe("gateway webhook surface", () => {
  it("captures the winner's authorization when the gateway supports authorize/capture", async () => {
    _setGatewayForTesting(createAuthorizeCaptureGateway());
    const student = await pool.query("insert into students (parent_id, name) values (1, 'Auth Kid') returning id");
    const booking = await request(app).post("/api/bookings").send({ studentId: student.rows[0].id, trialClassId: 1 });

    const pay = await request(app).post(`/api/bookings/${booking.body.id}/pay`).send({});
    expect(pay.body.status).toBe("confirmed");

    const payment = await pool.query("select gateway_status from payments where booking_id = $1", [booking.body.id]);
    expect(payment.rows[0].gateway_status).toBe("captured");
  });

  it("rejects a webhook with a bad or missing signature", async () => {
    const res = await request(app)
      .post("/api/gateway/webhook")
      .set("X-Gateway-Signature", "not-a-real-signature")
      .send({ type: "charge.succeeded", chargeId: "ch_x", paymentIntentId: "pi_x", bookingId: 1, amountCents: 5000 });
    expect(res.status).toBe(400);

    const noSig = await request(app)
      .post("/api/gateway/webhook")
      .send({ type: "charge.succeeded", chargeId: "ch_x", paymentIntentId: "pi_x", bookingId: 1, amountCents: 5000 });
    expect(noSig.status).toBe(400);
  });

  it("delivering the same charge event twice never double-confirms or double-refunds", async () => {
    const student = await pool.query("insert into students (parent_id, name) values (1, 'Replay Kid') returning id");
    const booking = await request(app).post("/api/bookings").send({ studentId: student.rows[0].id, trialClassId: 1 });

    // Use the real async surface directly: start the payment intent, then
    // ask the mock gateway to "complete" it (returns the webhook event +
    // valid signature) and deliver that webhook twice.
    const { initiatePayment } = await import("../src/payments.js");
    const { paymentIntentId } = await initiatePayment(booking.body.id);

    const complete = await request(app).post("/api/gateway/_mock/complete").send({ paymentIntentId });
    expect(complete.status).toBe(200);
    const { event, signature } = complete.body;

    const first = await request(app).post("/api/gateway/webhook").set("X-Gateway-Signature", signature).send(event);
    expect(first.status).toBe(200);
    expect(first.body.status).toBe("confirmed");

    const second = await request(app).post("/api/gateway/webhook").set("X-Gateway-Signature", signature).send(event);
    expect(second.status).toBe(200);
    expect(second.body.status).toBe("confirmed");

    const confirmedCount = await pool.query(
      "select count(*)::int as n from bookings where id = $1 and status = 'confirmed'",
      [booking.body.id],
    );
    expect(confirmedCount.rows[0].n).toBe(1);

    const paymentRows = await pool.query("select count(*)::int as n from payments where booking_id = $1", [
      booking.body.id,
    ]);
    expect(paymentRows.rows[0].n).toBe(1); // unique gateway_charge_id blocked the duplicate insert
  });
});
