import express from "express";
import session from "express-session";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BookingError,
  confirmPayment,
  createBooking,
  getBooking,
  getBookingDetail,
  getRoster,
  listTrialClasses,
} from "./bookings.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();
  app.use(express.json());
  app.use(
    session({
      secret: process.env.SESSION_SECRET ?? "demo-secret-not-for-prod",
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: "lax" },
    }),
  );
  app.use(express.static(path.join(__dirname, "public")));

  app.get("/flow", (_req, res) => res.redirect("/flow/booking.html"));

  app.get("/api/trial-classes", async (_req, res, next) => {
    try {
      res.json(await listTrialClasses());
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/trial-classes/:id/roster", async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      res.json(await getRoster(id));
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/bookings", async (req, res, next) => {
    try {
      const { studentId, trialClassId } = req.body ?? {};
      if (!Number.isInteger(studentId) || !Number.isInteger(trialClassId)) {
        return res.status(400).json({ error: "studentId and trialClassId are required integers" });
      }
      const booking = await createBooking(studentId, trialClassId);
      res.status(201).json(booking);
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/bookings/:id", async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const booking = await getBooking(id);
      if (!booking) return res.status(404).json({ error: "Booking not found" });
      res.json(booking);
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/bookings/:id/pay", async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      const simulateFailure = Boolean(req.body?.simulateFailure);
      const result = await confirmPayment(id, { simulateFailure });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // --- Session-based 3-page flow (Booking -> Payment -> Roster) ---
  // Mirrors the endpoints above, but keeps "which booking am I currently
  // working on" server-side in the session instead of the client passing a
  // bookingId around, so the 3 pages don't need to share state any other way.

  app.get("/api/session", async (req, res, next) => {
    try {
      const booking = req.session.bookingId ? await getBookingDetail(req.session.bookingId) : null;
      res.json({ studentId: req.session.studentId ?? null, bookingId: req.session.bookingId ?? null, booking });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/session/book", async (req, res, next) => {
    try {
      const { studentId, trialClassId } = req.body ?? {};
      if (!Number.isInteger(studentId) || !Number.isInteger(trialClassId)) {
        return res.status(400).json({ error: "studentId and trialClassId are required integers" });
      }
      const booking = await createBooking(studentId, trialClassId);
      req.session.studentId = studentId;
      req.session.bookingId = booking.id;
      res.status(201).json(booking);
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/session/pay", async (req, res, next) => {
    try {
      if (!req.session.bookingId) {
        return res.status(400).json({ error: "No booking in progress for this session" });
      }
      const simulateFailure = Boolean(req.body?.simulateFailure);
      const result = await confirmPayment(req.session.bookingId, { simulateFailure });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/session/reset", (req, res) => {
    req.session.studentId = undefined;
    req.session.bookingId = undefined;
    res.status(204).end();
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof BookingError) {
      const statusByCode: Record<string, number> = {
        STUDENT_NOT_FOUND: 404,
        CLASS_NOT_FOUND: 404,
        BOOKING_NOT_FOUND: 404,
        DUPLICATE_CONFIRMED: 409,
        BOOKING_NOT_PAYABLE: 409,
      };
      return res.status(statusByCode[err.code] ?? 400).json({ error: err.message, code: err.code });
    }
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
