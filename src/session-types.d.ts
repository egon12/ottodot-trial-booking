import "express-session";

declare module "express-session" {
  interface SessionData {
    studentId?: number;
    bookingId?: number;
  }
}
