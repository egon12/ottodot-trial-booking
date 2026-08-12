import { randomUUID } from "node:crypto";
import { GatewayError, type CreatePaymentIntentResult, type GatewayEvent, type PaymentGateway } from "./types.js";

interface Intent {
  bookingId: number;
  amountCents: number;
  chargeId: string;
  outcome: "succeeded" | "failed";
}

/**
 * Mock "hosted checkout" gateway: charges immediately when the parent
 * completes the gateway-hosted page (SAQ-A style). No manual capture -
 * money moves as soon as the charge succeeds, so a losing racer must be
 * refunded (see refund() and src/payments.ts's loser branch).
 */
export function createHostedCheckoutGateway(): PaymentGateway {
  const intents = new Map<string, Intent>();
  const refundsByIdempotencyKey = new Map<string, { refundId: string; status: "refunded" }>();

  return {
    supportsAuthorizeCapture: false,

    async createPaymentIntent(bookingId, amountCents, options = {}) {
      const paymentIntentId = `pi_${randomUUID()}`;
      const chargeId = `ch_${randomUUID()}`;
      intents.set(paymentIntentId, {
        bookingId,
        amountCents,
        chargeId,
        outcome: options.forceDecline ? "failed" : "succeeded",
      });
      return {
        paymentIntentId,
        redirectUrl: `https://pay-gateway.example/checkout/${paymentIntentId}`,
      } satisfies CreatePaymentIntentResult;
    },

    async completeCheckout(paymentIntentId, options = {}) {
      const intent = intents.get(paymentIntentId);
      if (!intent) throw new GatewayError(`Unknown payment intent ${paymentIntentId}`, "UNKNOWN_INTENT");
      const failed = options.forceDecline ? true : intent.outcome === "failed";
      const event: GatewayEvent =
        !failed
          ? {
              type: "charge.succeeded",
              chargeId: intent.chargeId,
              paymentIntentId,
              bookingId: intent.bookingId,
              amountCents: intent.amountCents,
            }
          : {
              type: "charge.failed",
              chargeId: intent.chargeId,
              paymentIntentId,
              bookingId: intent.bookingId,
              amountCents: intent.amountCents,
            };
      return event;
    },

    async capture() {
      throw new GatewayError("Hosted checkout gateway charges on completion; capture is not supported", "NOT_SUPPORTED");
    },

    async void() {
      throw new GatewayError("Hosted checkout gateway has no auth hold to void", "NOT_SUPPORTED");
    },

    async refund(paymentIntentId, idempotencyKey) {
      const existing = refundsByIdempotencyKey.get(idempotencyKey);
      if (existing) return existing;
      const intent = intents.get(paymentIntentId);
      if (!intent) throw new GatewayError(`Unknown payment intent ${paymentIntentId}`, "UNKNOWN_INTENT");
      const result = { refundId: `re_${randomUUID()}`, status: "refunded" } as const;
      refundsByIdempotencyKey.set(idempotencyKey, result);
      return result;
    },
  };
}
