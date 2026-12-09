import { createHmac, timingSafeEqual } from "node:crypto";

function safeHexEqual(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length || aHex.length % 2 !== 0) return false;
  try {
    const a = Buffer.from(aHex, "hex");
    const b = Buffer.from(bHex, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** Verifies a Stripe `Stripe-Signature` header (`t=<unix>,v1=<hmac_sha256>`). */
export function verifyStripeSignature(params: {
  rawBody: string;
  signatureHeader: string | undefined;
  webhookSecret: string;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): boolean {
  const { rawBody, signatureHeader, webhookSecret } = params;
  if (!signatureHeader || !webhookSecret) return false;

  let timestamp = "";
  const signatures: string[] = [];
  for (const part of signatureHeader.split(",")) {
    const [key, value] = part.trim().split("=", 2);
    if (key === "t" && value) timestamp = value;
    if (key === "v1" && value) signatures.push(value);
  }

  if (!timestamp || signatures.length === 0) return false;
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum)) return false;

  const tolerance = params.toleranceSeconds ?? 300;
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - tsNum) > tolerance) return false;

  const expected = createHmac("sha256", webhookSecret).update(`${timestamp}.${rawBody}`).digest("hex");
  return signatures.some((sig) => safeHexEqual(sig, expected));
}

/** Verifies a Razorpay `x-razorpay-signature` HMAC-SHA256 hex header. */
export function verifyRazorpaySignature(params: {
  rawBody: string;
  signatureHeader: string | undefined;
  webhookSecret: string;
}): boolean {
  const { rawBody, signatureHeader, webhookSecret } = params;
  if (!signatureHeader || !webhookSecret) return false;
  const expected = createHmac("sha256", webhookSecret).update(rawBody).digest("hex");
  return safeHexEqual(signatureHeader.trim(), expected);
}
