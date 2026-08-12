import { afterAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers.js";

const app = createApp();

beforeEach(async () => {
  await resetDb();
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
    expect(pay.body.reason).toBe("simulated_failure");

    const booking = await request(app).get("/api/bookings/9");
    expect(booking.body.status).toBe("payment_failed");

    const roster = await request(app).get("/api/trial-classes/1/roster");
    expect(roster.body.roster.find((r: any) => r.booking_id === 9)).toBeUndefined();
  });
});

describe("last-seat race condition", () => {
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
  });
});
