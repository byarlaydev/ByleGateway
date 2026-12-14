// Server-side JavaScript examples delivered as text. Tests execute these against
// synthetic records only. No customer input is interpolated into the examples.
export const examples = {
  payments: {
    notes:
      "Node.js backend. Use a saved order after checking ownership. Persist the returned payment ID. Use an authenticated lookup or signed event to confirm payment before fulfilling. Retry timeouts with the original order.",
    code: `export async function bylePayment(order, action = "create") {
  const { GATEWAY_URL, GATEWAY_KEY } = process.env;
  if (!GATEWAY_URL || !GATEWAY_KEY || new URL(GATEWAY_URL).origin !== GATEWAY_URL ||
      !(GATEWAY_URL.startsWith("https://") || GATEWAY_URL === "http://127.0.0.1:4000")) {
    throw new Error("Configure the HTTPS gateway API and backend key");
  }
  if (!["create", "read", "refresh"].includes(action)) throw new Error("Unknown operation");
  const create = action === "create";
  if (!create && !/^[a-f0-9-]{36}$/i.test(order.paymentId ?? "")) throw new Error("Invalid saved payment ID");
  const suffix = create ? "" : "/" + encodeURIComponent(order.paymentId)
    + (action === "refresh" ? "/refresh" : "");
  const response = await fetch(GATEWAY_URL + "/v1/payments" + suffix, {
    method: action === "read" ? "GET" : "POST",
    headers: { Authorization: "Bearer " + GATEWAY_KEY, "Content-Type": "application/json" },
    body: create ? JSON.stringify({
      orderId: order.id, amount: order.totalKyat, currency: "MMK", description: order.description
    }) : undefined,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(create ? 25000 : 10000)
  });
  if (!response.ok) throw new Error("Byle HTTP " + response.status + ". Preserve the order ID.");
  const payment = await response.json();
  if (!payment.id || (order.paymentId && payment.id !== order.paymentId) ||
      payment.order_id !== order.id || payment.currency !== "MMK" ||
      payment.amount !== String(order.totalKyat)) throw new Error("Payment mismatch");
  return payment; // Keep the response on the server. Return only necessary UI fields.
}`,
  },
  webhook: {
    notes:
      "Node.js backend. Pass a size-limited raw Buffer and Fetch Headers. Reject verification errors with HTTP 401. Keep the clock under server control. In one database transaction deduplicate the event ID, lock the order, match payment ID, order ID, amount and currency, then enqueue fulfillment once for SUCCESS. Return 2xx after commit.",
    code: `import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyByleEvent(rawBody, headers, secret) {
  const timestamp = headers.get("Byle-Timestamp");
  const signature = headers.get("Byle-Signature");
  const id = headers.get("Byle-Event-Id");
  if (!secret || !Buffer.isBuffer(rawBody) || rawBody.length > 100000 ||
      !id || !timestamp || !/^\\d+$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      !signature || !/^[a-f0-9]{64}$/.test(signature)) throw new Error("Invalid webhook");
  const expected = createHmac("sha256", secret).update(timestamp + ".").update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) throw new Error("Invalid signature");
  const event = JSON.parse(rawBody.toString("utf8"));
  if (event.id !== id || event.type !== "payment.status_changed" || !event.data) {
    throw new Error("Unexpected webhook event");
  }
  return event;
}`,
  },
  checkout: {
    notes:
      "Use the latest server-verified record for the current order. For an embedded screen, render only the returned QR string, unchanged, with a quiet zone and a separate MMQR logo. Show PAYMENT POWERED BY MYANMYANPAY below it. Update the countdown every second and hide the QR and download together at zero. For hosted checkout use the private checkout_url.",
    code: `export function checkoutState(payment, now = Date.now()) {
  const deadline = Date.parse(payment.checkout_expires_at);
  const seconds = Number.isFinite(deadline)
    ? Math.max(0, Math.min(900, Math.ceil((deadline - now) / 1000))) : 0;
  const pending = payment.status === "PENDING";
  const qr = pending && seconds > 0 && payment.qr ? payment.qr : null;
  return {
    qr, seconds, canDownload: Boolean(qr),
    keepChecking: pending || payment.status === "CREATING"
  };
}`,
  },
};
