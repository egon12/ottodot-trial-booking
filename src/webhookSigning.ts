import { createHmac, timingSafeEqual } from "node:crypto";

const SECRET = process.env.GATEWAY_WEBHOOK_SECRET ?? "demo-webhook-secret-not-for-prod";

export function signGatewayPayload(payload: string): string {
  return createHmac("sha256", SECRET).update(payload).digest("hex");
}

export function isValidGatewaySignature(payload: string, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = Buffer.from(signGatewayPayload(payload), "utf8");
  const actual = Buffer.from(signature, "utf8");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}
