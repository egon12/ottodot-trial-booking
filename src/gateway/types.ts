export class GatewayError extends Error {
  constructor(
    message: string,
    public readonly code: "NOT_SUPPORTED" | "UNKNOWN_INTENT" | "HAS_ACTIVE_REFUND",
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

interface ChargeEventBase {
  chargeId: string;
  paymentIntentId: string;
  bookingId: number;
  amountCents: number;
}

export type GatewayEvent =
  | ({ type: "charge.succeeded" } & ChargeEventBase)
  | ({ type: "charge.authorized" } & ChargeEventBase)
  | ({ type: "charge.failed" } & ChargeEventBase)
  | { type: "refund.succeeded"; refundId: string; paymentIntentId: string }
  | { type: "refund.failed"; refundId: string; paymentIntentId: string }
  | { type: "capture.succeeded"; paymentIntentId: string };

export interface CreatePaymentIntentResult {
  paymentIntentId: string;
  redirectUrl: string;
}

/**
 * One adapter = one gateway integration mode. Both mock adapters below speak
 * this same interface so the rest of the app (webhook handler, routes) never
 * branches on which gateway is configured - only on `supportsAuthorizeCapture`
 * where the settlement strategy genuinely differs (see src/payments.ts).
 */
export interface PaymentGateway {
  readonly supportsAuthorizeCapture: boolean;

  createPaymentIntent(
    bookingId: number,
    amountCents: number,
    options?: { forceDecline?: boolean },
  ): Promise<CreatePaymentIntentResult>;

  /**
   * Test/dev-only: simulates the parent finishing the hosted checkout page
   * (or the gateway's redirect/3DS step) and returns the resulting webhook
   * event. A real gateway would deliver this asynchronously to our webhook
   * URL; we return it directly so callers can decide when/how to deliver it.
   *
   * `forceDecline` lets the simulated gateway page decide the outcome at
   * completion time (e.g. the parent "entering" a declining card number) -
   * this is how the demo UI simulates a declined payment, inside the gateway.
   */
  completeCheckout(paymentIntentId: string, options?: { forceDecline?: boolean }): Promise<GatewayEvent>;

  /** Only meaningful when supportsAuthorizeCapture is true; throws NOT_SUPPORTED otherwise. */
  capture(paymentIntentId: string): Promise<{ status: "captured" }>;

  /** Only meaningful when supportsAuthorizeCapture is true; throws NOT_SUPPORTED otherwise. */
  void(paymentIntentId: string): Promise<{ status: "voided" }>;

  /** Only meaningful when supportsAuthorizeCapture is false; throws NOT_SUPPORTED otherwise. */
  refund(paymentIntentId: string, idempotencyKey: string): Promise<{ refundId: string; status: "refunded" }>;
}
