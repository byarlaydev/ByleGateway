# Integrate an application

## Connect a coding agent

Open **Integration → MCP server for coding agents** in the owner dashboard. Copy the URL or the command for your client. The server provides public documentation, server-side JavaScript examples and synthetic tests through Streamable HTTP. It has no access to orders, keys, balances or payment operations. Never pass real order data, checkout URLs or credentials in a tool call. Your application's backend still needs its own secrets.

| Environment | MCP endpoint | Backend `GATEWAY_URL` |
| --- | --- | --- |
| Live | `https://live-gateway.byle.me/mcp` | `https://live-payment.byle.me` |

Byle Gateway runs live only. Use local mocks and synthetic inputs for tests. Never send test orders or test credentials to the live service. Choose the command for your client.

**[Codex](https://developers.openai.com/codex/mcp/)**

```sh
codex mcp add byle-gateway --url https://live-gateway.byle.me/mcp
```

**[Claude Code](https://code.claude.com/docs/en/mcp)**

```sh
claude mcp add --transport http byle-gateway https://live-gateway.byle.me/mcp
```

Open a new agent session in your project. In **Integration**, choose **Copy integration prompt** and paste it into your agent. You can also run `byle_integrate_mmqr` in a client that supports MCP prompts. Both use the same instructions to fetch the full guide, check the API and checkout origins, adapt the examples and test retries and signed events. For agents without MCP, use **Copy standalone guide**.

| Tool | Example arguments | Result |
| --- | --- | --- |
| `byle_get_integration_guide` | `{"topic":"payments"}` | API and checkout origins plus a section of the implementation guide. Use `{}` for the full guide. |
| `byle_get_code_example` | `{"example":"webhook"}` | Node.js examples for `payments`, `webhook` or `checkout`. |
| `byle_validate_payment_request` | `{"request":{"orderId":"test-1","amount":25000}}` | Checks synthetic input. Add `previous` with the original body to detect conflicting retries or changed IDs. |
| `byle_get_test_fixture` | `{"scenario":"duplicate"}` | Frozen clock, exact bytes and signed headers for local tests. Use only the public fixture key in isolated tests. |

Fixture scenarios cover `success`, `duplicate`, `stale`, `tampered`, `amount_mismatch`, `late_pending` and `refunded`. Never configure the fixture key on a deployed endpoint. Resources under `byle://integration/` cover `setup`, `payments`, `checkout`, `webhooks` and `tests`.

### Verify the connection

From the gateway repo run `node tests/mcp-smoke.mjs https://live-gateway.byle.me/mcp` to check discovery, tools, resources, prompt and host mapping without a payment. [Evaluation cases](MCP-evaluation.xml) cover agent reasoning across the tools.

The endpoint accepts MCP POSTs with a 32 KiB body limit and returns HTTP 405 on a plain browser GET. Use the plain URL without query parameters or an Authorization header. The service accepts requests from native clients without an Origin header and checks browser origins against the dashboard. It allows 180 calls per minute per client address per web process. The VPS proxy overwrites X-Forwarded-For. With TRUST_PROXY disabled, callers share the process limit.

For a custom single-origin HTTPS deployment, pass `MCP_PUBLIC_ORIGIN` to the web container as the exact dashboard origin without a trailing slash. Preserve Host and forward both `/mcp` and `/mcp/apps` to Next.js. For custom split deployments also update `gatewayApiOrigin` in `apps/web/lib/integration-prompt.ts` for the public API host. The hosted Byle deployment needs no new configuration.

## Create apps with MCP

Keep the public documentation connection. To let an agent create apps, open **Integration → Create apps with MCP** in the [Live dashboard](https://live-gateway.byle.me).

1. If the agent should also set up webhooks, check **Allow webhook setup** before selecting **Create MCP token**. This lets it add public hostnames to the allowlist for **every app in this environment**. It can assign the first webhook only to active apps it creates with this token.
2. Select **Create MCP token**. Store the one-time value as `BYLE_MCP_TOKEN` in the environment that starts your client. Keep it out of prompts, tool arguments, URLs, shell history and source control.

Existing tokens retain their permissions. Check for the **Apps + webhooks** label on the token. If you already created an app with an **Apps only** token, [configure its webhook in the dashboard](#4-receive-signed-status-notifications). A new token cannot take over an existing app.

For [Codex](https://developers.openai.com/codex/mcp/), register the private connection and restart your session.

```sh
codex mcp add byle-apps --url https://live-gateway.byle.me/mcp/apps --bearer-token-env-var BYLE_MCP_TOKEN
```

Clients must send the Live MCP token as a bearer credential on every request. Dashboard cookies and payment keys cannot authorize MCP calls. Never reuse a token from a retired workspace.

Private MCP calls change the live configuration. Ask your agent to call `byle_create_application` only after you approve the application name and live environment. Confirm each webhook destination separately. The examples below illustrate request formats with synthetic values. Do not submit them to the hosted service.

```json
{
  "name": "Example Store",
  "environment": "live",
  "idempotencyKey": "d58e5567-bb59-45e0-b929-da24e34a07e0"
}
```

Generate a fresh UUID for each new app. On a timeout, replay exactly the same arguments with the same token. A name conflict or reused request ID with changed details requires checking **API keys**. Each token allows up to 20 new apps in 24 hours. A retry of a successful request does not use that allowance.

The response contains the app ID, name, key prefix, environment, whether the key is available, and a dashboard link. Follow that link and choose **Reveal key** within one hour. Save the key to your backend as `GATEWAY_KEY`. After collection or expiry use **Keys & webhooks → Rotate API key** only if you need a replacement. Rotation immediately invalidates the previous key.

Tokens expire after 30 days. Choose **Revoke token** under **Integration** to stop further MCP access. Apps, keys, webhook settings and allowlist entries remain in place. MCP tools cannot read secrets or access payments.

### Set up a webhook with MCP

Use the same token with **Allow webhook setup** enabled for all three calls, including app creation. Choose a distinct UUID for each operation. If a request times out, retry with the same token and arguments, including the original `idempotencyKey`. An identical retry never rotates a signing secret.

**1. Add the hostname.** Ask the agent to call `byle_add_webhook_host` with the exact public hostname of your receiver. Omit the scheme, path, port and wildcards. Skip this step for an already allowed host. Each token can add up to 20 new hostnames in a rolling 24-hour period.

For a previously removed hostname, MCP requires a token issued after removal and checks that no app or pending delivery still uses the host. If either condition fails, review the affected destinations in **API keys → Webhook allowlist** before restoring access in the dashboard.

```json
{
  "environment": "live",
  "hostname": "hooks.example.com",
  "idempotencyKey": "74ff1bd6-beab-4b02-a55a-7ec3a11947a5"
}
```

**2. Set the first webhook.** Call `byle_configure_webhook` using the `id` returned by `byle_create_application` as `appId`. Use an HTTPS endpoint on port 443 with no credentials, query, fragment or redirect. Replace the sample hostname and app ID with your own values.

```json
{
  "environment": "live",
  "appId": "c9a982e1-2ea4-445b-9cba-f0e89fc550f5",
  "url": "https://hooks.example.com/webhooks/byle",
  "idempotencyKey": "664d1db4-c4d5-47c9-9000-bc35f04a0412"
}
```

**3. Collect the secret.** The gateway generates the signing secret. The agent receives a `secretClaimable` flag. Once the owner collects the secret, a retry returns `secretClaimable: false`. Within one hour of webhook setup, sign in and choose **API keys → Reveal signing secret** for that app. Store the value immediately as `GATEWAY_WEBHOOK_SECRET` in your receiving backend. The API key and signing secret each have a separate one-time reveal. Keep both out of chat.

Revoking the app’s API key or changing the webhook in the dashboard cancels any pending signing secret reveal. If you lose the secret or miss the one-hour window, choose **Keys & webhooks → Rotate signing secret** in the dashboard. Update your backend and retain the previous secret while earlier events are still queued. Use the dashboard to replace a configured URL or remove an allowed host.

## 1. Register and protect your key

If you used MCP, use the API key you collected for that app. Otherwise, add an application in the owner dashboard and copy its one-time key. Save the following settings in your app backend’s secret store.

```dotenv
GATEWAY_URL=https://live-payment.byle.me
GATEWAY_KEY=bg_your_application_secret
```

The URL is your NestJS API origin, not the dashboard. Never expose an app key, owner token, or webhook signing secret to a browser/mobile bundle. Every app is isolated; rotating a key retains the same app ID and payment history. Rotation immediately invalidates the old key, so deploy the new secret to your app promptly. Revocation blocks API access but does not stop reconciliation or callbacks for existing payments.

## 2. Create an order and payment

Save your order in your app database first. Read its amount from that trusted database, not customer-supplied input. Use a stable order ID on every retry.

```js
export async function createPayment(order) {
  const response = await fetch(`${process.env.GATEWAY_URL}/v1/payments`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.GATEWAY_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      orderId: order.id,
      amount: order.totalKyat,
      currency: "MMK",
      description: "Digital product order",
    }),
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok)
    throw new Error(
      `Gateway returned ${response.status}; preserve the order ID`,
    );
  return response.json();
}
```

Amounts are integers in whole kyat: 25000 means 25,000 MMK. A repeated order with identical details returns the existing record; changing its amount or description returns 409. The gateway sends its own UUID without hyphens (32 hexadecimal characters) to the provider, avoiding collisions between your apps. Public gateway payment IDs keep their UUID format.

## 3. Open hosted checkout

Store `payment.id` against your app’s order. Return `payment.checkout_url` from your backend and navigate the customer there. The checkout shows amount, order reference, MMQR, and current payment status. It polls automatically and stops displaying QR data after a 15-minute window or terminal status. A closed display window does not cancel the provider payment: late payments may still confirm.

Treat checkout URLs as private bearer links. They contain no app API key and cannot reveal another order without its unguessable token. The gateway does not accept arbitrary return URLs; customers return to your app themselves after completion. This avoids introducing open redirects.

Hosted checkout displays the supplied, unmodified MyanmarPay MMQR logo, only MMK amounts, a visible 15-minute countdown/progress indicator, and a functional Download QR link. The exact attribution **PAYMENT POWERED BY MYANMYANPAY** appears directly below the QR. The QR is rendered from the unchanged provider payload with its quiet zone and no logo overlay. The logo asset is available at your gateway origin's `/mmqr-logo.png`.

For an embedded flow, `payment.qr` is the raw EMVCo string. Render it with your own QR library, not as an image URL. Embedded screens must implement the same logo, MMK-only amount, attribution, countdown, and download requirements. When status is CREATING or QR is null, show a preparing state and wait for reconciliation.

## 4. Receive signed status notifications

The gateway operator must configure a stable, random `WEBHOOK_ENCRYPTION_KEY` once on the gateway API. Keep that key on the gateway.

If you already [set up the webhook with MCP](#set-up-a-webhook-with-mcp), skip to step 5. Saving the same URL in the dashboard rotates the signing secret.

1. In the Live dashboard, open **API keys → Webhook allowlist → Add hostname**. The same control is available inside **Keys & webhooks**. If the hostname is already listed, go to step 3.
2. Enter only the public hostname, such as `hooks.example.com`. Omit the scheme, port, path and wildcards. Each subdomain needs its own entry. All DNS answers must be public.
3. Under **API keys → Keys & webhooks** for the receiving app, save the full URL, such as `https://hooks.example.com/webhooks/byle`. Use HTTPS on port 443 without redirects.
4. Save the one-time `whsec_...` secret as `GATEWAY_WEBHOOK_SECRET` in the receiving app’s backend.
5. Process events idempotently. Any 2xx acknowledges receipt. Other responses trigger retries.

Dashboard changes take effect without a restart for all apps in that environment. Removing a hostname blocks later attempts, including retries, while preserving app URLs and signing secrets. The dashboard shows hostnames from `WEBHOOK_ALLOWED_HOSTS` as read-only. See [delivery operations](OPERATIONS.md#app-webhook-delivery) before changing a shared host.

Signature verification must use the **exact incoming body bytes**, before JSON parsing. For a Node.js backend:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyByleEvent(rawBody, headers, secret) {
  const timestamp = headers["byle-timestamp"];
  const signature = headers["byle-signature"];
  const eventId = headers["byle-event-id"];
  if (
    typeof timestamp !== "string" ||
    !/^\d+$/.test(timestamp) ||
    Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
    typeof signature !== "string" ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    typeof eventId !== "string"
  ) {
    throw new Error("Invalid or stale webhook");
  }
  const expected = createHmac("sha256", secret)
    .update(timestamp + ".")
    .update(rawBody)
    .digest("hex");
  if (
    !timingSafeEqual(
      Buffer.from(signature, "hex"),
      Buffer.from(expected, "hex"),
    )
  ) {
    throw new Error("Invalid webhook signature");
  }
  const event = JSON.parse(rawBody.toString("utf8"));
  if (event.id !== eventId || event.type !== "payment.status_changed") {
    throw new Error("Unexpected event");
  }
  return event;
}
```

For Express, mount `express.raw({type:'application/json',limit:'100kb'})` on your webhook route **before** a global `express.json()` middleware. Other frameworks need equivalent raw-body handling. Return 401 for invalid signatures. Never log secrets or raw signature headers.

Within one transaction in **your app database**:

- Insert the event ID into an inbox table with a unique constraint. If it already exists, acknowledge 2xx without repeating fulfillment.
- Find/lock the saved order and verify event payment ID, order ID, amount, and MMK currency against it.
- Fulfill only SUCCESS, once. Do not let a late PENDING event reverse an already paid order. Handle REFUNDED using your app’s refund policy.
- Commit inbox receipt and order change together, then return 2xx. Roll back and return a non-2xx if processing fails.

Notifications are at least once and can arrive out of order; fetch the current payment if uncertain. Each delivery retry has a fresh timestamp/signature but the **same event ID and body**. Ten automatic attempts are allowed, with exponential backoff from 30 seconds up to one hour. Inspect failures in the payment timeline and use **Resend notification** after fixing your app.

Saving a webhook URL again in the dashboard generates a new signing secret for future events. Queued events keep their old URL/secret. Keep the old verification secret available while those deliveries drain, or manually resolve their orders before removing it. An empty URL disables future events without deleting queued history.

## 5. Verify or poll payment status

```js
export async function readPayment(paymentId) {
  const response = await fetch(
    `${process.env.GATEWAY_URL}/v1/payments/${encodeURIComponent(paymentId)}`,
    {
      headers: { Authorization: `Bearer ${process.env.GATEWAY_KEY}` },
      cache: "no-store",
      signal: AbortSignal.timeout(10000),
    },
  );
  if (!response.ok)
    throw new Error(`Payment lookup failed: ${response.status}`);
  return response.json();
}
```

You can retain polling as a fallback: your browser polls **your app backend**, which uses its secret to read the gateway. Fulfill only when status is SUCCESS and order ID, amount, currency, and saved payment ID match your order. A displayed QR, checkout redirect, or create response is not proof of payment.

The gateway automatically checks pending/creating payments. It does not regenerate provider payments after an uncertain create. If a create times out, retry the same request to retrieve its gateway ID, then wait or call `POST /v1/payments/:id/refresh`. Check **Needs attention** for persistent failures. Payments older than seven days need manual reconciliation through the owner dashboard or API; investigate unresolved creations in the provider portal before replacing an order.

## 6. Test the complete flow

Use a disposable local database, a mock provider and synthetic orders. Point your app at your local API. Open the local checkout, simulate a signed provider callback, watch status become SUCCESS and confirm that your app receives a signed notification and fulfills exactly once. Replay the notification to test deduplication. Temporarily return 503 from the local webhook endpoint, restore it and verify retry recovery.

Never run these tests against the live gateway or scan a test QR with a banking app. Mock tests cannot establish merchant connectivity or approval.

Hosted checkout uses the supplied MMQR logo unchanged, attribution below the unmodified QR payload, a server-anchored 15-minute display timer and a PNG download. Refresh and visibility recovery only fetch the same capability URL; they never create payments. Cached display data is scoped to the checkout token in session storage and QR display waits for current server verification. Closing or timing out the display is not cancellation.
