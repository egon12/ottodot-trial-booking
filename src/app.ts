import express from "express";
import session from "express-session";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BookingError,
  createBooking,
  getBooking,
  getBookingDetail,
  getParentByEmail,
  getParentById,
  getRoster,
  listParents,
  listStudentsByParent,
  listTrialClasses,
} from "./bookings.js";
import { getGateway, getGatewayForMode, type GatewayMode } from "./gateway/index.js";
import { handleGatewayEvent, initiatePayment, payAndSettle } from "./payments.js";
import { isValidGatewaySignature, signGatewayPayload } from "./webhookSigning.js";

declare module "express-session" {
  interface SessionData {
    parentId?: number;
    studentId?: number;
    bookingId?: number;
    paymentIntentId?: string;
    gatewayMode?: GatewayMode;
  }
}

const GATEWAY_MODES: GatewayMode[] = ["hosted_checkout", "authorize_capture"];

function isGatewayMode(value: unknown): value is GatewayMode {
  return typeof value === "string" && (GATEWAY_MODES as string[]).includes(value);
}

/** Resolve the gateway adapter for the current session's chosen mode. */
function sessionGateway(req: express.Request) {
  const mode = req.session.gatewayMode;
  return mode ? getGatewayForMode(mode) : getGateway();
}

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

  app.get("/", (_req, res) => res.redirect("/flow/login.html"));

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
      const result = await payAndSettle(id, { forceDecline: simulateFailure });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // --- Gateway integration surface ---
  // The routes above take the "instant demo" shortcut (payAndSettle settles
  // synchronously). These two routes are the real, webhook-shaped surface a
  // production gateway would talk to: /webhook is what the gateway calls
  // (signature-verified, idempotent - see src/payments.ts); /_mock/complete
  // stands in for the parent finishing the gateway-hosted checkout page,
  // since there's no real gateway/browser redirect in this take-home.

  app.post("/api/gateway/webhook", async (req, res, next) => {
    try {
      const rawBody = JSON.stringify(req.body);
      const signature = req.header("X-Gateway-Signature");
      if (!isValidGatewaySignature(rawBody, signature)) {
        return res.status(400).json({ error: "Invalid webhook signature" });
      }
      const result = await handleGatewayEvent(req.body, sessionGateway(req));
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/gateway/_mock/complete", async (req, res, next) => {
    try {
      if (process.env.NODE_ENV === "production") return res.status(404).end();
      const { paymentIntentId, forceDecline } = req.body ?? {};
      if (typeof paymentIntentId !== "string") {
        return res.status(400).json({ error: "paymentIntentId is required" });
      }
      const gateway = sessionGateway(req);
      const event = await gateway.completeCheckout(paymentIntentId, { forceDecline: Boolean(forceDecline) });
      const signature = signGatewayPayload(JSON.stringify(event));
      res.json({ event, signature });
    } catch (err) {
      next(err);
    }
  });

  // --- Session-based 3-page flow (Login -> Booking -> Payment -> Roster) ---
  // The flow is built around a logged-in parent: login selects the parent
  // account (demographic demo, no password), and booking is then scoped to
  // that parent's own children rather than an arbitrary student dropdown.
  // Session state (which parent, which student, which booking) lives
  // server-side, tied to the browser's session cookie - these pages never
  // pass a bookingId around themselves.

  app.get("/api/parents", async (_req, res, next) => {
    try {
      res.json(await listParents());
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/session/login", async (req, res, next) => {
    try {
      const { email } = req.body ?? {};
      if (typeof email !== "string" || !email.trim()) {
        return res.status(400).json({ error: "email is required" });
      }
      const parent = await getParentByEmail(email);
      if (!parent) return res.status(404).json({ error: "No parent found for that email", code: "PARENT_NOT_FOUND" });
      req.session.parentId = parent.id;
      const students = await listStudentsByParent(parent.id);
      res.json({ parent, students });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/session/logout", (req, res) => {
    req.session.parentId = undefined;
    req.session.studentId = undefined;
    req.session.bookingId = undefined;
    req.session.paymentIntentId = undefined;
    req.session.gatewayMode = undefined;
    res.status(204).end();
  });

  app.get("/api/session", async (req, res, next) => {
    try {
      const parentId = req.session.parentId ?? null;
      const parent = Number.isInteger(parentId) ? await getParentById(parentId as number) : null;
      const students = parent ? await listStudentsByParent(parent.id) : [];
      const booking = req.session.bookingId ? await getBookingDetail(req.session.bookingId) : null;
      res.json({
        parent,
        students,
        studentId: req.session.studentId ?? null,
        bookingId: req.session.bookingId ?? null,
        booking,
        gatewayMode: req.session.gatewayMode ?? null,
      });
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
      // Booking is scoped to the logged-in parent's own children: a parent may
      // only book for their own kids, not any student in the system.
      const parentId = req.session.parentId;
      if (!Number.isInteger(parentId)) {
        return res.status(401).json({ error: "Login required", code: "LOGIN_REQUIRED" });
      }
      const students = await listStudentsByParent(parentId as number);
      if (!students.some((s) => s.id === studentId)) {
        return res.status(403).json({ error: "That student is not your child", code: "STUDENT_NOT_YOURS" });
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
      const result = await payAndSettle(req.session.bookingId, { forceDecline: simulateFailure });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Async gateway version of the step above: starts the payment (creates the
  // gateway payment intent and returns the hosted-checkout redirect), instead
  // of settling synchronously. The browser then "redirects" to the gateway
  // checkout page (flow/gateway-checkout.html in this demo), and the booking
  // is only settled when the gateway webhook arrives (POST /api/gateway/webhook).
  app.post("/api/session/pay/start", async (req, res, next) => {
    try {
      if (!req.session.bookingId) {
        return res.status(400).json({ error: "No booking in progress for this session" });
      }
      // The payment page lets the parent pick which gateway capability to use;
      // remember it for the whole checkout so _mock/complete and the webhook
      // settle against the same adapter.
      if (req.body && "gatewayMode" in req.body) {
        if (!isGatewayMode(req.body.gatewayMode)) {
          return res.status(400).json({ error: `gatewayMode must be one of: ${GATEWAY_MODES.join(", ")}` });
        }
        req.session.gatewayMode = req.body.gatewayMode;
      }
      const gateway = sessionGateway(req);
      const { paymentIntentId, redirectUrl } = await initiatePayment(req.session.bookingId, {}, gateway);
      req.session.paymentIntentId = paymentIntentId;
      res.json({ paymentIntentId, redirectUrl, gatewayMode: req.session.gatewayMode });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/session/reset", (req, res) => {
    req.session.parentId = undefined;
    req.session.studentId = undefined;
    req.session.bookingId = undefined;
    req.session.paymentIntentId = undefined;
    req.session.gatewayMode = undefined;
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
