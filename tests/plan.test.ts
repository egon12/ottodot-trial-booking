import { afterAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app.js";
import { pool } from "../src/db/pool.js";
import { resetDb } from "./helpers.js";

const app = createApp();

async function freshStudent(name: string): Promise<number> {
  const r = await pool.query("insert into students (parent_id, name) values (1, $1) returning id", [name]);
  return r.rows[0].id;
}

async function bookAndReturnId(studentId: number, trialClassId: number): Promise<number> {
  const res = await request(app).post("/api/bookings").send({ studentId, trialClassId });
  expect(res.status).toBe(201);
  return res.body.id as number;
}

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await pool.end();
});

describe("1. booking happy path", () => {
  it("1.1 confirms a fresh booking on an available class and increments the roster", async () => {
    const studentId = await freshStudent("Happy Kid");
    const bookingId = await bookAndReturnId(studentId, 1); // Intro to Science, 0 confirmed

    const pay = await request(app).post(`/api/bookings/${bookingId}/pay`).send({});
    expect(pay.body.status).toBe("confirmed");

    const roster = await request(app).get("/api/trial-classes/1/roster");
    expect(roster.body.roster.length).toBe(1);
    expect(roster.body.roster[0].student_id).toBe(studentId);
  });

  it("1.2 booking status is visible via GET /api/bookings/:id after submission", async () => {
    const studentId = await freshStudent("Status Watcher");
    const bookingId = await bookAndReturnId(studentId, 1);

    const beforePay = await request(app).get(`/api/bookings/${bookingId}`);
    expect(beforePay.body.status).toBe("pending_payment");

    await request(app).post(`/api/bookings/${bookingId}/pay`).send({});
    const afterPay = await request(app).get(`/api/bookings/${bookingId}`);
    expect(afterPay.body.status).toBe("confirmed");
  });
});

describe("2. duplicate bookings", () => {
  it("2.3 same child may book different classes", async () => {
    // Student 2 is confirmed in class 2 (Trial Math).
    const booking = await request(app).post("/api/bookings").send({ studentId: 2, trialClassId: 1 });
    expect(booking.status).toBe(201);

    const pay = await request(app).post(`/api/bookings/${booking.body.id}/pay`).send({});
    expect(pay.body.status).toBe("confirmed");
  });

  it("2.2 KNOWN BUG: payment on a second pending booking for the same child+class is handled without a 500", async () => {
    // This documents a real defect, do NOT silence it: the second pay hits the
    // unique partial index (bookings student+class WHERE confirmed) and the
    // violation escapes as an unhandled 500 instead of a graceful result.
    const studentId = await freshStudent("Twice Booked");
    const b1 = await bookAndReturnId(studentId, 1);
    const b2 = await bookAndReturnId(studentId, 1); // duplicate while both pending

    const r1 = await request(app).post(`/api/bookings/${b1}/pay`).send({});
    expect(r1.body.status).toBe("confirmed");

    // Second payment must not crash (500) nor create a second confirmed row.
    const r2 = await request(app).post(`/api/bookings/${b2}/pay`).send({});
    expect(r2.status).toBeLessThan(500);
    expect(r2.body.status).not.toBe("confirmed");

    const confirmed = await pool.query(
      "select count(*)::int as n from bookings where student_id = $1 and trial_class_id = 1 and status = 'confirmed'",
      [studentId],
    );
    expect(confirmed.rows[0].n).toBe(1);
  });
});

describe("3. overbooking / capacity", () => {
  it("3.1 booking the 4th (last) seat successfully confirms", async () => {
    // Class 2 (Trial Math) has exactly 3 confirmed -> 1 seat left.
    const studentId = await freshStudent("Fourth Seat");
    const bookingId = await bookAndReturnId(studentId, 2);

    const pay = await request(app).post(`/api/bookings/${bookingId}/pay`).send({});
    expect(pay.body.status).toBe("confirmed");

    const roster = await request(app).get("/api/trial-classes/2/roster");
    expect(roster.body.roster.length).toBe(4);
  });

  it("3.3 a seat_lost payment failure records exactly one payment row, and it gets refunded", async () => {
    const studentId = await freshStudent("Too Late Kid");
    const bookingId = await bookAndReturnId(studentId, 3); // class 3 is already full

    await request(app).post(`/api/bookings/${bookingId}/pay`).send({});
    const payments = await pool.query(
      "select gateway_status, reason, refund_status from payments where booking_id = $1",
      [bookingId],
    );
    expect(payments.rows).toHaveLength(1);
    // Money did move (hosted-checkout charges on completion) - the seat claim
    // rejected it after the fact, so it's refunded, not "failed".
    expect(payments.rows[0].gateway_status).toBe("succeeded");
    expect(payments.rows[0].reason).toBe("seat_lost");
    expect(payments.rows[0].refund_status).toBe("refunded");
  });
});

describe("4. payment failure", () => {
  it("4.2 payment_failed is terminal; recovery happens via a fresh booking", async () => {
    const studentId = await freshStudent("Retry Kid");
    const bookingId = await bookAndReturnId(studentId, 1);

    const fail = await request(app).post(`/api/bookings/${bookingId}/pay`).send({ simulateFailure: true });
    expect(fail.body.status).toBe("payment_failed");

    // Design decision (see TEST_PLAN 4.2): payment_failed is terminal, not retryable.
    const retry = await request(app).post(`/api/bookings/${bookingId}/pay`).send({});
    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe("BOOKING_NOT_PAYABLE");

    // Recovery = the parent starts a new booking; the seat was never consumed.
    const freshBookingId = await bookAndReturnId(studentId, 1);
    const ok = await request(app).post(`/api/bookings/${freshBookingId}/pay`).send({});
    expect(ok.body.status).toBe("confirmed");

    const roster = await request(app).get("/api/trial-classes/1/roster");
    expect(roster.body.roster.some((r: any) => r.booking_id === freshBookingId)).toBe(true);
  });

  it("4.3 a failed payment releases the seat for another parent", async () => {
    // Class 2 has 1 seat left. A's payment fails, then B takes it.
    const studentA = await freshStudent("Failing Parent Kid");
    const bookingA = await bookAndReturnId(studentA, 2);
    const fail = await request(app).post(`/api/bookings/${bookingA}/pay`).send({ simulateFailure: true });
    expect(fail.body.status).toBe("payment_failed");

    const classes = await request(app).get("/api/trial-classes");
    // seats_remaining serializes as bigint -> string (KNOWN API wart, see VERIFICATION.md).
    expect(Number(classes.body.find((c: any) => c.id === 2).seats_remaining)).toBe(1);

    const studentB = await freshStudent("Lucky Second Parent Kid");
    const bookingB = await bookAndReturnId(studentB, 2);
    const ok = await request(app).post(`/api/bookings/${bookingB}/pay`).send({});
    expect(ok.body.status).toBe("confirmed");
  });
});

describe("5. last-seat race", () => {
  it("5.3 with three concurrent payers, exactly one is confirmed", async () => {
    const ids = [
      await freshStudent("Racer C"),
      await freshStudent("Racer D"),
      await freshStudent("Racer E"),
    ];
    const bookings = await Promise.all(ids.map((id) => bookAndReturnId(id, 2)));

    const results = await Promise.all(
      bookings.map((id) => request(app).post(`/api/bookings/${id}/pay`).send({})),
    );

    const statuses = results.map((r) => r.body.status).sort();
    expect(statuses).toEqual(["confirmed", "payment_failed", "payment_failed"]);

    const roster = await request(app).get("/api/trial-classes/2/roster");
    expect(roster.body.roster.length).toBe(4);
  });
});

describe("6. admin / roster view", () => {
  it("6.1 roster lists only confirmed children, with their statuses", async () => {
    // Class 1 has two pending bookings (students 1 and 3), none confirmed.
    const class1 = await request(app).get("/api/trial-classes/1/roster");
    expect(class1.body.roster).toHaveLength(0);

    // Class 2 has three confirmed students with the expected status.
    const class2 = await request(app).get("/api/trial-classes/2/roster");
    expect(class2.body.roster).toHaveLength(3);
    for (const row of class2.body.roster as any[]) {
      expect(row.status).toBe("confirmed");
    }
  });

  it("6.2 list endpoint reports seats_remaining per class", async () => {
    const res = await request(app).get("/api/trial-classes");
    const byId = Object.fromEntries(res.body.map((c: any) => [c.id, c]));

    // seats_remaining serializes as bigint -> string (KNOWN API wart, see VERIFICATION.md).
    expect(Number(byId[1].seats_remaining)).toBe(4);
    expect(Number(byId[2].seats_remaining)).toBe(1);
    expect(Number(byId[3].seats_remaining)).toBe(0);

    // After a confirmation, seats_remaining drops.
    const studentId = await freshStudent("Counter Kid");
    const bookingId = await bookAndReturnId(studentId, 1);
    await request(app).post(`/api/bookings/${bookingId}/pay`).send({});
    const after = await request(app).get("/api/trial-classes");
    const afterById = Object.fromEntries(after.body.map((c: any) => [c.id, c]));
    expect(Number(afterById[1].seats_remaining)).toBe(3);
  });
});

describe("7. data integrity invariants", () => {
  it("7.3 every confirmed booking has a settled (succeeded/captured) payment", async () => {
    const studentId = await freshStudent("Paid Properly Kid");
    const bookingId = await bookAndReturnId(studentId, 1);
    await request(app).post(`/api/bookings/${bookingId}/pay`).send({});

    const rows = await pool.query(
      `select b.id,
              exists(select 1 from payments p
                     where p.booking_id = b.id and p.gateway_status in ('succeeded', 'captured')) as has_success
       from bookings b where b.status = 'confirmed'`,
    );
    for (const row of rows.rows) {
      expect(row.has_success).toBe(true);
    }
  });

  it("7.4 paying an already-confirmed booking is rejected as BOOKING_NOT_PAYABLE", async () => {
    // Student 2 confirmed in class 2 (from seed).
    const confirmed = await pool.query(
      "select id from bookings where status = 'confirmed' and student_id = 2 and trial_class_id = 2",
    );
    const res = await request(app)
      .post(`/api/bookings/${confirmed.rows[0].id}/pay`)
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("BOOKING_NOT_PAYABLE");
  });

  it("7.2 the database itself rejects a second confirmed row for a child+class", async () => {
    const studentId = await freshStudent("Constraint Defender");
    await pool.query(
      "insert into bookings (student_id, trial_class_id, status) values ($1, 1, 'confirmed')",
      [studentId],
    );
    // Unique partial index (student_id, trial_class_id) WHERE status='confirmed' blocks a 2nd row.
    await expect(
      pool.query("insert into bookings (student_id, trial_class_id, status) values ($1, 1, 'confirmed')", [studentId]),
    ).rejects.toThrow();
  });

  it("7.1 never more than four confirmed students", async () => {
    const ids = await Promise.all([1, 2, 3, 4, 5].map((i) => freshStudent(`Flood Kid ${i}`)));
    for (const id of ids) {
      await bookAndReturnId(id, 1);
    }
    const results = await Promise.all(
      ids.map(async (id) => {
        const booking = await pool.query("select id from bookings where student_id = $1", [id]);
        return request(app).post(`/api/bookings/${booking.rows[0].id}/pay`).send({});
      }),
    );
    const confirmed = results.filter((r) => r.body.status === "confirmed").length;
    expect(confirmed).toBeLessThanOrEqual(4);

    const roster = await request(app).get("/api/trial-classes/1/roster");
    expect(roster.body.roster.length).toBeLessThanOrEqual(4);
  });
});