import { BadRequestException, ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { MMPaySDK } from "mmpay-node-sdk";
// MyanMyanPay accepts at most 32 characters; retain the complete UUID without hyphens.
export function providerReference(id: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
    throw new BadRequestException("Invalid payment identifier");
  return id.replace(/-/g, "").toLowerCase();
}
export function gatewayReference(id: string) {
  if (/^[0-9a-f]{32}$/i.test(id))
    return `${id.slice(0,8)}-${id.slice(8,12)}-${id.slice(12,16)}-${id.slice(16,20)}-${id.slice(20)}`.toLowerCase();
  providerReference(id);
  return id.toLowerCase();
}

// Both QR creation and subsequent lookups must match the reserved whole-MMK
// amount. Some responses use a decimal string. Check it before JS coercion
// can hide a fractional difference or accept an array as an amount.
export function validateProviderPayment(
  expected: { id: string; amount: string | number },
  result: { orderId: string; amount: unknown; currency?: string; status: string; qr?: string },
) {
  const amount = result.amount;
  if (
    result.orderId !== providerReference(expected.id) ||
    !(typeof amount === "number" || (typeof amount === "string" && /^\d{1,9}(?:\.0+)?$/.test(amount))) ||
    Number(amount) !== Number(expected.amount) ||
    ("currency" in result && result.currency !== "MMK")
  )
    throw new ConflictException("Provider payment details do not match");
  if (!["PENDING", "SUCCESS", "FAILED", "EXPIRED", "CANCELLED", "REFUNDED"].includes(result.status))
    throw new ServiceUnavailableException("Unknown provider payment status");
  // Reject malformed text before it can invalidate an entire SQL batch.
  if (result.qr != null && (typeof result.qr !== "string" || /[\u0000\uD800-\uDFFF]/u.test(result.qr)))
    throw new ServiceUnavailableException("Invalid provider payment QR");
  return { status: result.status, qr: result.qr?.trim() ? result.qr : null };
}

export function provider() {
  if (process.env.NODE_ENV === "production" && providerMode() === "sandbox")
    throw new ServiceUnavailableException("The deployed gateway requires live MyanMyanPay credentials.");
  const {
    MMPAY_APP_ID: appId,
    MMPAY_PUBLISHABLE_KEY: publishableKey,
    MMPAY_SECRET_KEY: secretKey,
    MMPAY_API_BASE_URL: apiBaseUrl,
  } = process.env;
  if (
    !appId ||
    !publishableKey ||
    !secretKey ||
    !apiBaseUrl ||
    !process.env.PUBLIC_API_URL
  )
    throw new ServiceUnavailableException(
      "Configure MyanMyanPay credentials and PUBLIC_API_URL first",
    );
  return MMPaySDK({ appId, publishableKey, secretKey, apiBaseUrl });
}
export async function upstream<T>(operation: () => Promise<T>): Promise<T> {
  // shortcut: the SDK cannot abort requests; replace the adapter if sustained upstream timeouts occur.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Provider timeout")), 15000);
      }),
    ]);
    if (
      !result ||
      result instanceof Error ||
      typeof result !== "object" ||
      !("orderId" in result)
    )
      throw new Error("Invalid provider response");
    return result;
  } catch {
    throw new ServiceUnavailableException(
      "Provider request failed. Reconcile this order before retrying.",
    );
  } finally {
    clearTimeout(timer);
  }
}

export function providerMode(): "sandbox" | "live" | "unconfigured" {
  if (
    !process.env.MMPAY_APP_ID ||
    !process.env.MMPAY_PUBLISHABLE_KEY ||
    !process.env.MMPAY_SECRET_KEY ||
    !process.env.MMPAY_API_BASE_URL
  )
    return "unconfigured";
  return process.env.MMPAY_PUBLISHABLE_KEY.includes("_test_") ||
    process.env.MMPAY_SECRET_KEY.includes("_test_")
    ? "sandbox"
    : "live";
}
