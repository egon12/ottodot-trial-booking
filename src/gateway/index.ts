import { createAuthorizeCaptureGateway } from "./authorizeCaptureGateway.js";
import { createHostedCheckoutGateway } from "./hostedCheckoutGateway.js";
import type { PaymentGateway } from "./types.js";

export type GatewayMode = "hosted_checkout" | "authorize_capture";

function buildGateway(mode: GatewayMode): PaymentGateway {
  return mode === "authorize_capture" ? createAuthorizeCaptureGateway() : createHostedCheckoutGateway();
}

const byMode = new Map<GatewayMode, PaymentGateway>();
let forced: PaymentGateway | null = null;

/**
 * Return the adapter for a specific settlement mode. Each mode keeps its own
 * singleton instance for the process lifetime so a payment intent created by
 * one mode is always completed/refunded/voided by the *same* adapter (each
 * adapter holds its own in-memory intent store). Callers pick a mode per
 * checkout (e.g. the payment page choosing between authorize+capture and
 * charge+refund) rather than a per-process default.
 */
export function getGatewayForMode(mode: GatewayMode): PaymentGateway {
  if (forced) return forced;
  let gateway = byMode.get(mode);
  if (!gateway) {
    gateway = buildGateway(mode);
    byMode.set(mode, gateway);
  }
  return gateway;
}

function defaultMode(): GatewayMode {
  return process.env.PAYMENT_GATEWAY_MODE === "authorize_capture" ? "authorize_capture" : "hosted_checkout";
}

/**
 * Convenience default used by non-session paths (e.g. the synchronous /pay
 * shortcut and the desks that took a testing override). Mirrors the old
 * process-global behaviour.
 */
export function getGateway(): PaymentGateway {
  if (forced) return forced;
  return getGatewayForMode(defaultMode());
}

/** Test-only: force a specific adapter instance regardless of env. Pass null to clear the override. */
export function _setGatewayForTesting(gateway: PaymentGateway | null) {
  forced = gateway;
}

export type { PaymentGateway, GatewayEvent, CreatePaymentIntentResult } from "./types.js";
export { GatewayError } from "./types.js";
export { createHostedCheckoutGateway } from "./hostedCheckoutGateway.js";
export { createAuthorizeCaptureGateway } from "./authorizeCaptureGateway.js";
