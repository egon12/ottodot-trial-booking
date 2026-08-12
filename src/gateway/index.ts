import { createAuthorizeCaptureGateway } from "./authorizeCaptureGateway.js";
import { createHostedCheckoutGateway } from "./hostedCheckoutGateway.js";
import type { PaymentGateway } from "./types.js";

export type GatewayMode = "hosted_checkout" | "authorize_capture";

function buildGateway(mode: GatewayMode): PaymentGateway {
  return mode === "authorize_capture" ? createAuthorizeCaptureGateway() : createHostedCheckoutGateway();
}

let cached: { mode: GatewayMode; gateway: PaymentGateway } | null = null;
let forced: PaymentGateway | null = null;

/**
 * One gateway adapter for the process lifetime, chosen by config
 * (PAYMENT_GATEWAY_MODE) - not a per-request flag. Swapping settlement
 * strategy means picking a different gateway/product tier, which happens at
 * deploy time, not per checkout.
 */
export function getGateway(): PaymentGateway {
  if (forced) return forced;
  const mode: GatewayMode = process.env.PAYMENT_GATEWAY_MODE === "authorize_capture" ? "authorize_capture" : "hosted_checkout";
  if (!cached || cached.mode !== mode) {
    cached = { mode, gateway: buildGateway(mode) };
  }
  return cached.gateway;
}

/** Test-only: force a specific adapter instance regardless of env. Pass null to clear the override. */
export function _setGatewayForTesting(gateway: PaymentGateway | null) {
  forced = gateway;
}

export type { PaymentGateway, GatewayEvent, CreatePaymentIntentResult } from "./types.js";
export { GatewayError } from "./types.js";
export { createHostedCheckoutGateway } from "./hostedCheckoutGateway.js";
export { createAuthorizeCaptureGateway } from "./authorizeCaptureGateway.js";
