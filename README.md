# Byle Gateway

A single-owner payment gateway shared by your apps. Next.js serves the dashboard and hosted checkout, NestJS serves the API and background worker, PostgreSQL stores payments and delivery jobs, and MyanMyanPay processes MMQR payments.

## Included

- Database-backed, revocable owner sessions and one-time, hashed app keys with in-place rotation and revocation.
- Idempotent integer-MMK payments, hosted QR checkout, authoritative status checks, and signed provider callbacks.
- Automatic reconciliation of missed callbacks and uncertain creations.
- Signed app webhooks with encrypted secrets, durable retries, restart recovery, delivery history, and manual resend.
- Payment event timeline and a Needs attention view for stale payments, reconciliation errors, and failed deliveries.
- PostgreSQL-backed totals, server-side search/filtering, pagination, and complete CSV export.
- Live dashboard with a setup checklist, database and worker checks, and callback history.
- Production container configuration with HTTPS termination, private database/admin routes, request limits, and security headers.

## Start locally

Use Node.js 22.13+ (Node 24 LTS recommended), npm, and Docker Compose.

```sh
npm ci
cp .env.example .env
```

Set a unique owner password of at least 16 characters and generate **separate** random secrets for `OWNER_TOKEN`, `WEBHOOK_ENCRYPTION_KEY`, and `RUNTIME_DATABASE_PASSWORD` using `openssl rand -hex 32`. Keep `.env` private and out of source control. Set `CHECKOUT_ORIGIN=http://127.0.0.1:3000` for local checkout. Use a local mock provider with synthetic credentials for development.

Use the exact `RUNTIME_DATABASE_PASSWORD` value in `DATABASE_URL` for the `byle_app` role. `MIGRATION_DATABASE_URL` uses the local bootstrap role (`byle:byle_local`) to create the schema and provision the restricted runtime role. The normal API cannot create schemas, create roles, or act as a database superuser. Production Compose constructs these two URLs separately.

```sh
docker compose up -d postgres
npm run db:migrate -w apps/api
npm run dev
```

Open <http://127.0.0.1:3000>. You will be redirected to the owner sign-in page. Use the `OWNER_PASSWORD` from your private `.env`. Every dashboard screen reads PostgreSQL; a new database shows zero payments and an empty application list until you register your own apps. The API is <http://127.0.0.1:4000> and PostgreSQL uses loopback port **55432**.

For existing installations, back up the database, apply `db:migrate`, and restart the API. The migration adds fields/tables and generates private checkout tokens for older records without deleting payment history. Migration versions are recorded in `gateway_migrations`.

## Find transaction history

Sign in to [Live transactions](https://live-gateway.byle.me/?view=transactions) with your owner password and authenticator. Overview defaults to 30 days. Transactions opens the last 365 days and lets you filter by app, status and order. **API keys** lists connected apps, their lifetime transaction counts and their webhook controls. Only live data appears here. Historical test orders and keys stay separate.

## Telegram notifications

In **Settings → Telegram notifications**, enter the bot token and chat ID, choose the payment statuses and select **Save notifications**. Use **Send test message** to verify the saved destination. All live applications share this chat. Alerts start with the next verified status change. The defaults cover successful, refunded, failed, expired and cancelled payments.

Each alert includes the application, merchant order ID, amount, status and Myanmar time. The owner can pause delivery or disconnect the bot. Pausing, disconnecting or replacing credentials cancels pending alerts. A message already in transit may still arrive.

Run database migration 10 before deploying the API. Keep the existing `WEBHOOK_ENCRYPTION_KEY` and enable the background worker. The token is encrypted at rest and never returned by the settings API. The worker retries transient delivery failures independently of payment reconciliation. Review delivery errors in Settings. Run `npm run test:telegram -w apps/api` against a local test database for synthetic payment and bot coverage.

## Remove an application

Open **API keys** in the Live dashboard. **Revoke key** stops API access while keeping the application and webhooks configured. You can rotate the key later. To remove an application permanently, choose **Delete app**, enter its exact name and confirm. This removes the app from the dashboard, disables its key and webhooks, and preserves the payment history and audit trail. Search Transactions by the original app name to find past orders.

Resolve payments in progress and pending webhook deliveries before deleting. Deleting an app does not cancel payments or refund customers.

## Connect payments and app notifications

Obtain live merchant credentials and the API base URL from MyanMyanPay. For the hosted Byle deployment, set `PUBLIC_API_URL=https://live-payment.byle.me` and configure the provider callback as `https://live-payment.byle.me/webhooks/mmpay`. For your own deployment, substitute your reachable HTTPS API origin without a trailing slash. Never reuse test credentials in production. The SDK treats either credential containing `_test_` as a test configuration.

Register an application and copy its key. Your app backend calls `POST /v1/payments`; the response includes `checkout_url` and QR data. Send customers to the hosted URL or render the QR in your own app. Never expose your app key in browser code, and fulfill orders only from a verified payment record or signed notification checked against your order database.

To receive signed payment notifications, open the [Live dashboard](https://live-gateway.byle.me).

1. Open **API keys → Webhook allowlist → Add hostname**. Enter the exact public hostname, such as `hooks.example.com`. You can also add it inside **Keys & webhooks**.
2. In the app’s **Keys & webhooks**, save the full HTTPS URL, such as `https://hooks.example.com/webhooks/byle`. Store the one-time signing secret in your app’s backend.

The allowlist applies to every app in that environment. Dashboard changes take effect without a restart. Hostnames configured through `WEBHOOK_ALLOWED_HOSTS` remain available as read-only entries. The gateway checks DNS and pins a public address for each request.

- [Connect an AI coding agent to the public MCP guide](docs/INTEGRATION.md#connect-a-coding-agent)
- [Create applications, API keys and optional webhooks through private MCP](docs/INTEGRATION.md#create-apps-with-mcp)
- [Integration walkthrough and webhook verification](docs/INTEGRATION.md)
- [API reference, filters, checkout, and delivery controls](docs/API.md)
- [Deployment, secrets, worker behavior, backups, and recovery](docs/OPERATIONS.md)
- [Railway services, releases, and production setup](docs/RAILWAY.md)

See the [MyanMyanPay Node SDK documentation](https://docs.myanmyanpay.com/sdk-node/). Keep tests local. Never scan a test QR with a live banking app.

## Verify

```sh
npm test
npm run typecheck
npm run build
npm run test:integration -w apps/api
```

The integration test creates and drops an isolated, randomly named PostgreSQL schema. It uses a local provider mock, never moves money, and covers concurrent idempotency, isolation, callbacks, worker recovery, encrypted app webhooks, retries, expired leases, rotation, checkout privacy, and reports beyond 500 records. It needs permission to create/drop a schema in the development database and free ports 4401/4402.

With both development servers running, `npm run test:session` verifies owner login, cross-origin rejection, registration, and revocation through the Next.js proxy, logout replay rejection, and restricted database privileges, removing its temporary app afterward.

For private MCP tests, run both services locally with a disposable test database and synthetic `_test_` credentials. The command `node tests/mcp-apps.mjs` checks private MCP discovery, permissions, webhook setup, concurrent retries, token limits, one-time key and signing secret collection, and revocation. Start the local test API with `node --require ./apps/api/test/public-dns.cjs apps/api/dist/main.js` after building to provide synthetic DNS responses. It leaves synthetic audit records and soft-deleted apps.

Verify backup restoration against the local database:

```sh
docker compose exec -T postgres sh -s < deploy/verify-backup.sh
```

Build before starting development servers; `next build` and `next dev` must not write the same `.next` directory at once.

## Scope

Amounts are whole kyat (1–100,000,000 MMK) stored as PostgreSQL bigint and returned as strings. This is a single-owner gateway, not a bank or accounting ledger. MyanMyanPay manages merchant verification, settlement, and refunds; refund initiation is not implemented here. There are no team accounts, subscription plans, or additional providers.

Live payments require production credentials and a reachable HTTPS callback. Local tests cannot verify provider connectivity, merchant approval, DNS, TLS issuance or offsite backup storage.
