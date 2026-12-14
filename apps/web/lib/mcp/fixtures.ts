import { createHmac } from "node:crypto";
import * as z from "zod/v4";

const expectations = {
  success: "Verify the signature and order. Fulfill the matching order once.",
  duplicate:
    "Both attempts have valid signatures and the same event ID. Acknowledge both and fulfill once.",
  stale: "The signature is valid but the timestamp is 301 seconds old. Return 401.",
  tampered: "The body changed after signing. Return 401.",
  amount_mismatch:
    "The signature is valid but the amount differs from the order. Hold for review without fulfillment.",
  late_pending: "A delayed PENDING event follows SUCCESS. Keep the order paid and fulfill once.",
  refunded:
    "A REFUNDED event follows SUCCESS. Apply the refund policy without a second fulfillment.",
};
export const scenario = z.enum(Object.keys(expectations) as (keyof typeof expectations)[]);

export const fixtureSchema = z.object({
  scenario,
  instructions: z.string(),
  testClockUnix: z.number(),
  testSigningKey: z.string(),
  savedOrder: z.object({
    id: z.string(),
    totalKyat: z.number(),
    paymentId: z.string(),
    currency: z.string(),
  }),
  deliveries: z.array(
    z.object({
      headers: z.object({
        "Byle-Timestamp": z.string(),
        "Byle-Signature": z.string(),
        "Byle-Event-Id": z.string(),
      }),
      rawBody: z.string(),
    }),
  ),
  expected: z.string(),
});

// Public, deterministic test vectors. Never sign arbitrary bytes or accept a caller's key.
export function webhookFixture(name: keyof typeof expectations) {
  const testClockUnix = 1767225600;
  const testSigningKey = "public-test-vector-only-never-configure";
  const savedOrder = {
    id: "order-1049",
    totalKyat: 25000,
    currency: "MMK",
    paymentId: "11111111-1111-4111-8111-111111111111",
  };
  function delivery(status: "SUCCESS" | "PENDING" | "REFUNDED", age = 0) {
    const id = {
      SUCCESS: "22222222-2222-4222-8222-222222222222",
      PENDING: "33333333-3333-4333-8333-333333333333",
      REFUNDED: "44444444-4444-4444-8444-444444444444",
    }[status];
    const created = status === "PENDING" ? 500 : status === "REFUNDED" ? 10 : 400;
    const payload = JSON.stringify({
      id,
      type: "payment.status_changed",
      createdAt: new Date((testClockUnix - created) * 1000).toISOString(),
      data: {
        id: savedOrder.paymentId,
        orderId: savedOrder.id,
        amount: name === "amount_mismatch" ? "26000" : String(savedOrder.totalKyat),
        currency: savedOrder.currency,
        status,
      },
    });
    const timestamp = String(testClockUnix - age);
    return {
      headers: {
        "Byle-Timestamp": timestamp,
        "Byle-Signature": createHmac("sha256", testSigningKey)
          .update(timestamp + "." + payload)
          .digest("hex"),
        "Byle-Event-Id": id,
      },
      rawBody: name === "tampered" ? payload.replace("25000", "26000") : payload,
    };
  }
  const deliveries = [delivery("SUCCESS", name === "stale" ? 301 : 30)];
  if (name === "duplicate") deliveries.push(delivery("SUCCESS"));
  if (name === "late_pending") deliveries.push(delivery("PENDING"));
  if (name === "refunded") deliveries.push(delivery("REFUNDED"));
  return {
    scenario: name,
    instructions:
      "Synthetic local test only. Freeze the clock at testClockUnix. Use testSigningKey only in the test, pass each rawBody as exact UTF-8 bytes and process deliveries in sequence. Never send these to a deployed webhook.",
    testClockUnix,
    testSigningKey,
    savedOrder,
    deliveries,
    expected: expectations[name],
  };
}
