import { gateways } from "./workspace";

// Only generated documentation uses this mapping. Never forward a payment,
// token, app key or checkout URL from an old workspace to the live service.
export function integrationWebOrigin(gatewayUrl: string) {
  const { origin, host } = new URL(gatewayUrl);
  if (host === gateways.live.host || host === "gateway.byle.me" || host === "payment.byle.me")
    return "https://" + gateways.live.host;
  return origin;
}

// Byle's VPS splits the dashboard/checkout origin from the server-to-server API.
// A single-origin deployment (e.g. Railway) serves both at the same address.
export function gatewayApiOrigin(gatewayUrl: string) {
  const origin = integrationWebOrigin(gatewayUrl);
  if (origin === "https://" + gateways.live.host) return gateways.live.api;
  if (origin === "http://127.0.0.1:3000" || origin === "http://localhost:3000")
    return "http://127.0.0.1:4000";
  return origin;
}

// Only public implementation guidance belongs here. Both the owner dashboard
// and the independent, read-only MCP transport use this contract.
export function integrationGuides(gatewayUrl: string) {
  return {
    setup: `Integrate this application with my existing Byle Gateway for MyanMyanPay MMQR payments. Inspect the app's framework, authentication, orders, database, and existing payment code first. Implement the complete flow using its existing conventions and dependencies.

Store these variables on the application server.
- GATEWAY_URL=${gatewayApiOrigin(gatewayUrl)}
- GATEWAY_KEY=<this application's bg_ API key, supplied through backend secrets>
- GATEWAY_WEBHOOK_SECRET=<the whsec_ signing secret, supplied through backend secrets>
Never request secrets in chat, commit them, log them, or expose them in browser/mobile code. Add placeholder entries to the app's environment example. The gateway owner can use API keys → Add application. With separate owner approval and a private MCP connection at ${integrationWebOrigin(gatewayUrl)}/mcp/apps, byle_create_application can register a new app and generate its key. Only the owner can reveal it once within one hour under API keys → Reveal key. Do not use owner credentials or another app's key.
Byle operates live only. Use credentials issued for this live app. Never reuse a test key or forward a test payment to the live API. Test locally using a mock provider and synthetic data only. Do not create real payments or change live settings during tests. Never send credentials, customer data or checkout links to the MCP server.`,

    payments: `Payment API\nThe hosted API creates real payments. Use a mock transport for tests. Use Authorization: Bearer GATEWAY_KEY on server requests.
1. POST /v1/payments with JSON {"orderId":"order-1049","amount":25000,"currency":"MMK","description":"Order payment"}. Read the amount from the authenticated customer's saved order in the app database, never from browser input. Amount is an integer from 1 to 100000000 whole kyat. orderId is 1–100 ASCII letters, digits, dots, underscores, or hyphens; description is at most 200 characters. Persist the order first and reuse exactly the same orderId, amount, and description on retries. Changed details return 409. Timeouts/5xx do not prove payment creation failed. Never generate a replacement order automatically.
2. Responses are direct payment objects with id, order_id, amount (string), currency, status, qr, and checkout_url. Persist the gateway payment id against the local order. Redirect the customer to checkout_url when present for hosted checkout. Treat this URL as a private bearer link. Treat CREATING or PENDING without a QR as preparing. Honor terminal states first. There is no configurable return URL. Provide an order-status page in this app for customers returning themselves.
3. GET /v1/payments/:id reads the current record. POST /v1/payments/:id/refresh reconciles with the provider. Encode IDs in paths. Poll only through this app's authenticated backend, enforcing order ownership, with bounded backoff and request timeouts. Retry transient failures using the original order. A checkout display expires after 15 minutes, but late payment may still succeed.
4. Creation or exact replay returns 201. Reads and refreshes return 200. Handle 400 invalid input, 401 invalid key, 404 missing or foreign payment, 409 conflicting details, 429 rate limit and 503 uncertain outcome or service unavailable. Initial creation does not trigger a status notification.`,

    checkout: `MMQR checkout
- Display only MMK prices. Clearly show the official, unmodified MyanmarPay MMQR logo separately from the QR. Use the gateway logo asset at ${integrationWebOrigin(gatewayUrl)}/mmqr-logo.png. Preserve its colors and aspect ratio.
- Only show a QR when the latest server response is PENDING, qr is available and the display deadline is in the future. The authenticated API can retain a QR after that deadline. Render the exact provider QR payload with a normal black-on-white QR and quiet zone. Never edit the payload, recolor it, crop it, or overlay the logo on the code.
- Show PAYMENT POWERED BY MYANMYANPAY directly below the QR.
- Show a visible 15-minute countdown with a progress indicator based on checkout_expires_at, never a timer that resets on reload. Hide the QR and disable download after the display deadline or terminal status. The display ending does not cancel a provider payment. Keep checking for late success.
- Provide a working Download QR button while the QR is active. Prefer the gateway hosted checkout, which already implements these UI rules. If building an embedded payment screen, implement and test every rule above.`,

    webhooks: `Signed notifications
- Implement POST /webhooks/byle on public HTTPS port 443. Redirects and private addresses are rejected. Send MyanMyanPay callbacks to the gateway for provider verification.
- In the Live dashboard, the owner uses API keys → Webhook allowlist → Add hostname or adds it inside Keys & webhooks. Enter only the exact public hostname, such as hooks.example.com, without a scheme, path, port or wildcard. Skip hosts already listed, including read-only entries from WEBHOOK_ALLOWED_HOSTS. Dashboard changes apply immediately to every live app. Removing a host blocks subsequent delivery attempts, including retries, and preserves URLs and signing secrets.
- The owner can save the full URL, such as https://hooks.example.com/webhooks/byle, under API keys → Keys & webhooks for this app and store the one-time signing secret in the app backend.
- For owner-requested automatic setup, use a private ${integrationWebOrigin(gatewayUrl)}/mcp/apps connection with Allow webhook setup enabled. Use environment "live" and the same Live token that created the app. Call byle_add_webhook_host with environment, hostname and idempotencyKey, then byle_configure_webhook with environment, appId, url and a different idempotencyKey. Generate a UUID for each step and reuse it on retries. The exact HTTPS URL must have no credentials, query or fragment. Only the owner can collect the secret under API keys → Reveal signing secret within one hour. Never save the same URL again in the dashboard after MCP setup because that rotates the secret.
- Read the exact incoming raw body bytes before JSON parsing, with a 100 KB limit. Headers are Byle-Timestamp (Unix seconds), Byle-Signature (64 hex characters), and Byle-Event-Id. Reject missing/malformed headers and timestamps more than 300 seconds from now. Compute HMAC-SHA256 using GATEWAY_WEBHOOK_SECRET over timestamp + '.' + exact raw body bytes, and compare decoded signatures in constant time. Do not verify a reserialized JSON body. Reject invalid signatures with 401.
- After verification, parse {"id":"event-uuid","type":"payment.status_changed","createdAt":"ISO timestamp","data":{"id":"payment-uuid","orderId":"order-1049","amount":"25000","currency":"MMK","status":"SUCCESS"}}. Require body id to match Byle-Event-Id and type to equal payment.status_changed. Payment API uses order_id. Notification data uses orderId.
- In one app-database transaction, deduplicate event.id with a unique constraint, lock the matching local order, verify saved payment id, order ID, amount, and MMK currency, and update/fulfill exactly once only on SUCCESS. Commit event receipt and order changes together. Acknowledge previously processed events with 2xx. Return non-2xx after a processing failure so it retries. For external fulfillment, use the app's durable outbox/idempotent job mechanism. Never trust a redirect, QR display, or browser claim as proof of payment.
- Events may be duplicated or arrive out of order. Retries retain the same event ID/body but receive fresh timestamps/signatures. Automatic delivery makes up to ten attempts. Never downgrade a paid order on a late PENDING event. Query the gateway if uncertain. Handle CREATING, PENDING, SUCCESS, FAILED, EXPIRED, CANCELLED, and REFUNDED deliberately. Refunds follow the app's policy. This gateway has no refund-initiation endpoint. Rotating webhook configuration creates a new secret. Retain old verification secrets while queued deliveries drain.`,

    tests: `Deliver a working checkout action, authenticated order-status UI with preparing/pending/paid/failure states, webhook endpoint, required database migration, environment example, and integration documentation. Test authentication/order ownership, trusted amounts, stable-order retries, raw-body signature verification, stale/tampered events, duplicate/out-of-order delivery, transaction rollback/retry, and exactly-once fulfillment. Run the app's relevant checks. Document the exact webhook URL and owner setup steps. Use synthetic orders, a mock payment provider and signed fixtures locally. Do not create real payments or submit test orders to the hosted API. Mock results do not prove live merchant connectivity or fulfillment. Missing merchant credentials are a setup blocker, never a reason to add fake success behavior.
Use a frozen test clock with the synthetic webhook fixtures. Include a late payment after the QR display ends, an altered amount signed with a valid test signature, and a rotation with the previous signing key still needed for queued events.`,
  };
}

// Keep the full guide independent so an MCP lookup never returns instructions
// to call the same tool again.
export function integrationGuide(gatewayUrl: string) {
  return Object.values(integrationGuides(gatewayUrl)).join("\n\n");
}

export function integrationPrompt(gatewayUrl: string) {
  return `Implement and test MyanMyanPay MMQR checkout in this project using the Byle Gateway MCP server.

Use the read-only byle-gateway server at ${integrationWebOrigin(gatewayUrl)}/mcp over Streamable HTTP without credentials. If its tools are unavailable, show me how to connect this endpoint before proceeding.
Use this payment API setting only on the application backend.
GATEWAY_URL=${gatewayApiOrigin(gatewayUrl)}

1. Call byle_get_integration_guide with {"topic":"all"}. Check that webOrigin and apiOrigin match the URLs above. Inspect the project's existing authentication, orders and payment code.
2. Call byle_get_code_example with {"example":"payments"}, then repeat for "checkout" and "webhook". Adapt the examples to the project's stack. Implement checkout, order tracking and signed webhook verification. Check ownership and the saved order amount. Fulfill a matching SUCCESS payment exactly once.
3. Use byle_validate_payment_request with synthetic request and previous objects to test identical retries and conflicting amounts. Call byle_get_test_fixture with {"scenario":"success"}, then repeat for "duplicate", "stale", "tampered", "amount_mismatch", "late_pending" and "refunded". Run each case locally with the supplied frozen clock.
4. Run the tests and report what passed, any blockers, the exact hostname for API keys → Webhook allowlist → Add hostname and the full HTTPS URL for the app’s Keys & webhooks.

Use synthetic data only in public MCP calls. Test locally with a mock provider. Byle operates live only. Never reuse test credentials or forward a test order to the live API. Private MCP setup needs a separate owner request confirming the live app and destination. Keep GATEWAY_KEY and GATEWAY_WEBHOOK_SECRET in backend secrets. Never share keys, customer data or private checkout links in chat or MCP. Do not create real payments or change live settings.`;
}
