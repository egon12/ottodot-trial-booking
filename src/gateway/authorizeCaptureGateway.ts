import { randomUUID } from "node:crypto";
import { GatewayError, type CreatePaymentIntentResult, type GatewayEvent, type PaymentGateway } from "./types.js";

interface Intent {
  bookingId: number;
  amountCents: number;
  chargeId: string;
  outcome: "authorized" | "failed";
  captured: boolean;
  voided: boolean;
}

/**
 * Mock "authorize then capture" gateway: completing checkout only places a
 * hold on the card - no money moves until capture() is called. The loser of
 * a seat race never has money moved at all; we just void() the hold. See
 * PAYMENT_RACE_CONDITION.md #5 for why this is preferred when supported.
 */
export function createAuthorizeCaptureGateway(): PaymentGateway {
  const intents = new Map<string, Intent>();

  return {
    supportsAuthorizeCapture: true,

    async createPaymentIntent(bookingId, amountCents, options = {}) {
      const paymentIntentId = `pi_${randomUUID()}`;
      const chargeId = `ch_${randomUUID()}`;
      intents.set(paymentIntentId, {
        bookingId,
        amountCents,
        chargeId,
        outcome: options.forceDecline ? "failed" : "authorized",
        captured: false,
        voided: false,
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
              type: "charge.authorized",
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

    async capture(paymentIntentId) {
      const intent = intents.get(paymentIntentId);
      if (!intent) throw new GatewayError(`Unknown payment intent ${paymentIntentId}`, "UNKNOWN_INTENT");
      intent.captured = true;
      return { status: "captured" } as const;
    },

    async void(paymentIntentId) {
      const intent = intents.get(paymentIntentId);
      if (!intent) throw new GatewayError(`Unknown payment intent ${paymentIntentId}`, "UNKNOWN_INTENT");
      intent.voided = true;
      return { status: "voided" } as const;
    },

    async refund() {
      throw new GatewayError("Authorize/capture gateway: nothing to refund, void the auth hold instead", "NOT_SUPPORTED");
    },
  };
}
