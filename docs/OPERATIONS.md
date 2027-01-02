# Operations and deployment

## Private MCP

Run the normal migration before upgrading the services. Version 7 creates `mcp_tokens` and adds three nullable columns to `apps` for token attribution, retry detection and one-time key collection. Existing apps keep their current keys. The API needs the existing `WEBHOOK_ENCRYPTION_KEY` and configured payment environment. Keep the worker running to clear expired encrypted copies. The API enforces the one-hour deadline even if the worker is offline.

Version 8 adds `mcp_tokens.webhooks`, the `mcp_webhook_requests` retry records and the `apps.mcp_webhook_claim_until` and `apps.mcp_webhook_locked` columns. Existing tokens keep app creation access only. Issue a new token with **Allow webhook setup** before creating an app that needs [automated webhook setup](INTEGRATION.md#set-up-a-webhook-with-mcp). No new environment variables are required.

Route `/mcp/apps` to Next.js over HTTPS, forward the Authorization header and exclude it from logs. Keep the internal API off the public network and redact `X-Byle-MCP-Token` on internal requests. The public `/mcp` endpoint remains read-only. Audit entries cover token permissions at issuance, revocation, app creation, allowlist additions, webhook setup and secret collection. Token revocation takes effect on subsequent requests without restarting either service.

## Application deletion

Apply migration 5 before starting the updated API. It adds a nullable `apps.deleted_at` column. Existing apps stay enabled or revoked as configured. A deleted app keeps its ID and display name so payments remain identifiable. Use **API keys → Revoke key** when temporary suspension is enough.

## Local operation and upgrades

Use `npm run db:migrate -w apps/api` before restarting upgraded services. The migration runs under a transaction/advisory lock, preserves existing records, adds the new worker/outbox/event tables and columns, and backfills missing checkout tokens. Versions are recorded in `gateway_migrations`. Future schema changes should append explicit versioned changes rather than alter existing deployed SQL assumptions.

By default, both Node services bind to loopback. PostgreSQL runs on loopback port 55432 using `compose.yaml`. The local development password is not a production password. Never expose `next dev` publicly.

## Production containers and HTTPS

The included `Dockerfile`, `compose.production.yaml`, and `deploy/Caddyfile` provide a small single-host deployment with separate Next.js/NestJS containers, PostgreSQL, a migration job, and Caddy. Only ports 80/443 are exposed. Caddy obtains HTTPS certificates after your DNS points to the host and the required ports are reachable. It denies `/admin`, `/admin/*`, and `/health` on the public API hostname; the dashboard proxy reaches admin routes over the private container network.

Set these in the deployment `.env`:

```dotenv
DASHBOARD_HOST=gateway.your-domain.com
PUBLIC_API_HOST=payments.your-domain.com
PUBLIC_API_URL=https://payments.your-domain.com
CHECKOUT_ORIGIN=https://gateway.your-domain.com
```

Also set a strong hexadecimal `POSTGRES_PASSWORD` (avoids URL-encoding ambiguity), a random owner token, an owner password of at least 16 characters, a separate runtime database password, a separate webhook encryption key, and your provider credentials and API base URL. Keep the file mode 600. No `.env` files are copied into container images. Each container receives only its explicit environment allowlist. Next.js has no database credentials, merchant keys, or webhook encryption key. The migration job alone receives admin database credentials. The API uses the restricted `byle_app` role.

```sh
docker compose -p byle-production -f compose.production.yaml up -d --build
```

Use a different project name from development to keep production volumes separate. Migration must succeed before the API starts. For upgrades, back up first, rebuild, and recreate the migration job before restarting the API:

```sh
docker compose -p byle-production -f compose.production.yaml build
docker compose -p byle-production -f compose.production.yaml run --rm migrate
docker compose -p byle-production -f compose.production.yaml up -d
```

Prefer VPN/proxy access controls for the owner dashboard as another layer. The public customer checkout must remain reachable. No public app signups or user accounts exist. The production proxy limits request bodies to 100 KB and supplies CSP, anti-framing, content-type, no-referrer, and no-store headers. The API limits each observed IP to 600 requests/minute; login has a ten-failure/minute limiter. Login failures are counted per trusted client address, so another address cannot consume your allowance. These counters are process-local: deploy one API replica, or introduce shared/proxy rate limiting before scaling. Trust only your controlled reverse proxy; do not expose the container API port directly. Hosted reads through the Next.js checkout proxy have an independent budget of 60 per minute per checkout and 12,000 per minute across checkouts. The checkout waits for `Retry-After` before polling again.

## Configuration

`MIGRATION_DATABASE_URL` belongs only to the migration process. `RUNTIME_DATABASE_PASSWORD` provisions `byle_app` and must match the runtime connection URL. `TRUST_PROXY=true` belongs only to the web container behind the controlled production proxy.

| Variable                                                      | Purpose                                                                           |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `DATABASE_URL`                                                | Restricted runtime PostgreSQL URL; production Compose uses `byle_app`             |
| `OWNER_TOKEN`                                                 | Random 32+ character server-only bearer token for Next.js → NestJS owner requests |
| `OWNER_PASSWORD`                                              | Long unique owner password (16+ characters required)                           |
| `API_ORIGIN`                                                  | Private API origin used by Next.js; Compose overrides to `http://api:4000`        |
| `PUBLIC_API_URL`                                              | Public HTTPS API origin, no trailing slash                                        |
| `CHECKOUT_ORIGIN`                                             | Public HTTPS Next.js/checkout origin                                              |
| `MMPAY_APP_ID` / `MMPAY_PUBLISHABLE_KEY` / `MMPAY_SECRET_KEY` | Matching merchant credentials                                                     |
| `MMPAY_API_BASE_URL`                                          | Actual provider-assigned API URL                                                  |
| `WEBHOOK_ENCRYPTION_KEY`                                      | Separate stable 32+ character secret for AES-256-GCM encryption                   |
| `WEBHOOK_ALLOWED_HOSTS`                                       | Optional comma-separated hostnames managed on the server, read-only in the dashboard |
| `WORKER_ENABLED`                                              | Defaults on; `false` disables worker only for controlled testing/maintenance      |
| `API_BIND_ADDRESS` / `PORT`                                   | Default loopback/4000; Compose uses private container interfaces                  |

The process environment takes precedence over local `.env`. Restart after changes. Owner sessions use random opaque tokens, stored only as SHA-256 hashes in PostgreSQL with an eight-hour expiry. Sign out deletes the server record before clearing the browser cookie; copied cookies cannot be reused after logout. Sessions are checked against the current owner password/token credential revision, so changing either and restarting the services invalidates existing sessions. Invalid legacy cookies are rejected.

`MIGRATION_DATABASE_URL` is used only by the migration process. Set `RUNTIME_DATABASE_PASSWORD` to a separate random hexadecimal secret; migrations provision `byle_app` with data access but without superuser, database creation, role creation, or schema creation privileges. Local development uses one private `.env` on your trusted workstation; the production containers receive separate explicit environment values. Never expose development servers or set `TRUST_PROXY=true` unless the web service can only be reached through your controlled reverse proxy.

**Do not replace or lose `WEBHOOK_ENCRYPTION_KEY` while encrypted app secrets/deliveries exist.** Back it up separately. Encryption-key rotation requires a controlled re-encryption migration; changing the variable alone makes stored secrets unreadable.

The SDK infers sandbox when either provider key contains `_test_`. Sandbox/live use separate databases, credentials, encryption keys, and callback URLs. Never switch an active database to another provider environment. The UI mode label reflects configuration, not merchant approval.

## Two dashboards, one sign-in

The two Byle workspaces share a single owner login when paired. The Live gateway handles the password and authenticator or recovery code, including visits that begin in Sandbox. Keep the Live authenticator and recovery codes. **Settings** in Live manages two-factor authentication. Sign out from either dashboard to revoke the session in both. A different browser or device still requires its own sign-in.

Only use this mode for the two exact Byle dashboard hostnames controlled by the same owner. Set `BYLE_SSO_WORKSPACE=live` on the web service at `live-gateway.byle.me` and `BYLE_SSO_WORKSPACE=sandbox` at `gateway.byle.me`. Provide the same random 32-byte hexadecimal `BYLE_SSO_SECRET` to both **web** services using secret storage. Generate a dedicated value with `openssl rand -hex 32`. Keep the API owner tokens and database credentials independent. Leave both SSO variables unset for a standalone deployment. For the paired VPS deployment, the `web` service in each Compose file has `env_file: .env.sso`. Each `.env.sso` contains only the two SSO variables and is readable only by its owner. Preserve this entry when replacing the Compose file. Apply migration 9 and enable MFA on Live before pairing. Deploy Live first and verify the Sandbox web service can reach Live over HTTPS.

The browser receives separate Secure, HttpOnly, host-only cookies. Sandbox sends a SHA-256 challenge to Live. A one-use, 60-second code returns to the fixed Sandbox callback. The Sandbox server exchanges it with the original browser verifier over HTTPS. The Live server authenticates the service and checks each delegated session against its parent, credential revision, MFA version and original eight-hour expiry. Neither a Live session token nor an API key crosses the dashboard boundary. Keep query strings and authorization headers out of proxy logs. Never cache `/sso/*`.

If Live is unavailable, Sandbox cannot sign in or validate dashboard sessions. Restore Live connectivity and verify the web service settings. If MFA is disabled, enable it again in Live before opening Sandbox. Each workspace retains its own payments, webhook destinations, API keys, MCP access, provider settings and audit history.

### Viewing an app across environments

In **API keys**, use the Live or Sandbox control beside an application. **Back to apps** returns to the list you started from. The dashboard matches active or revoked, undeleted apps by a unique name after trimming whitespace and ignoring case. A missing or duplicate name cannot select an app in the other workspace. No application is created, renamed, linked permanently or changed by viewing it.

Each signed-in dashboard resolves the opaque app reference to its own database ID. Webhook changes, key actions, transaction filters and CSV exports use that environment. API keys and webhook secrets stay on the dashboard that issued them. The existing one-time reveal rules still apply. Keep the same SSO secret on both web services. Rotating it invalidates saved app links. Webhook host allowlists and MCP token permissions remain workspace-wide.

## Worker and payment recovery

The API runs one worker tick every ten seconds, claiming at most five due reconciliation jobs and five outgoing deliveries using PostgreSQL row locks with `SKIP LOCKED`. Leases make jobs recoverable after a restart; outbound completion updates are fenced by a unique claim ID. Worker ticks do not overlap in one process. Restart-safe state lives in PostgreSQL, not memory. Monitor worker heartbeat using the owner setup checklist.

A new payment becomes eligible for reconciliation after 30 seconds. Pending/creating payments are checked approximately every minute after a successful lookup. Failures back off exponentially up to one hour. Automatic checks stop at seven days; older unresolved records remain visible for manual refresh/review. A missing callback never causes a fresh provider payment to be created. The SDK operation timeout is 15 seconds, but the SDK cannot abort its underlying request; late provider completion can still be recovered by the same payment ID.

A callback signature is verified before recording receipt, then an independent signed provider lookup validates the actual order/amount/currency/status. State transitions and outgoing event insertion are committed together. Paid records never regress to pending/failed. Conflicting terminal states are flagged for review; refunds follow a provider-reported SUCCESS → REFUNDED transition. Duplicate callbacks may add receipt events but cannot duplicate a status-change notification.

**Needs attention** selects payments with reconciliation errors, pending/creating records older than 30 minutes, and payments with exhausted webhook deliveries, within the selected date range. Use a longer date range when reviewing older records. A checkout window ending is not provider cancellation; never ask a customer to pay again until an uncertain order has been investigated.

## App webhook delivery

Use **API keys → Webhook allowlist → Add hostname** or open **Keys & webhooks** for an app. Enter an exact public hostname such as `hooks.example.com`. Dashboard entries persist in PostgreSQL and take effect without a restart. The list covers every app in the selected environment. Configure Live and Sandbox separately. To change a read-only server entry, update `WEBHOOK_ALLOWED_HOSTS` and restart the API with the new environment.

Removing a hostname blocks subsequent attempts to that host, including queued retries and manual resends. App URLs, signing secrets and queued events remain stored. Review other apps using the same hostname before removing it. To move a receiver, allow the new hostname first, update the app URL and keep the old host and secret available until its queue drains.

Only explicitly allowed HTTPS hostnames on port 443 are accepted. Private, loopback, link-local, multicast, mapped IPv4, and common transition-network addresses are blocked after DNS resolution. All DNS answers must pass; the selected vetted IP is pinned for the TLS request. Certificate verification remains enabled, redirects are not followed, and response bodies are not logged. DNS lookup is bounded to five seconds and the HTTPS request to ten seconds. The gateway encrypts signing secrets at rest. Dashboard setup displays a new secret immediately. For MCP setup the owner has one hour to choose **API keys → Reveal signing secret** once. Collection and expiry leave the encrypted signing secret in place for delivery.

Notifications have stable event IDs and exact serialized bodies. Each attempt has a fresh signed timestamp. Receivers must deduplicate and tolerate out-of-order delivery. Non-2xx responses or errors trigger up to ten attempts with exponential backoff capped at one hour. Exhausted deliveries become FAILED. Manual resend queues the same event, destination and secret and resets attempts. Disabling an app’s URL prevents future notifications while leaving existing jobs queued.

Keep logs private. Never log API keys, Authorization headers, cookies, secrets, signatures, or full provider bodies. Events contain selected status/error metadata only. The latest 200 events are shown per payment; the stored event history is retained. Establish retention appropriate to your usage before large volume growth.

## Backups and restoration

Back up PostgreSQL and the encryption key separately. The service stores hashes of API keys and MCP tokens. An MCP-created key also has an encrypted copy until collection or cleanup. Revoke, rotate and delete operations clear that copy. Protect backups that may contain pending keys. After restoring, review token revocations and rotate affected keys. The encryption key also protects webhook secrets. Protect database backups because they include payment history and private checkout links. Use encrypted offsite storage with a retention policy; a local Docker volume alone is not a backup.

Example production dump (store the result securely):

```sh
docker compose -p byle-production -f compose.production.yaml exec -T postgres pg_dump -U byle -d byle -Fc > byle-backup.dump
```

Verify a fresh backup by restoring it into an isolated temporary database inside the local container:

```sh
docker compose exec -T postgres sh -s < deploy/verify-backup.sh
```

For production, use the same command with `-p byle-production -f compose.production.yaml`. The script creates and drops only its own `byle_restore_check_*` database, removes its temporary dump, and checks migration version/core tables. It never overwrites the source database. Run restoration checks periodically and after schema upgrades. Provision offsite backup storage and scheduling in your deployment environment; no cloud storage credentials are assumed.

`docker compose down` retains volumes. `down -v` permanently deletes them. Avoid volume deletion unless you intend to erase all records.

## Verification boundary

Run `./node_modules/.bin/tsx tests/sso.integration.ts` against a disposable local migration database to check ticket expiry, concurrent redemption, MFA revision and logout. `tests/sso-browser.cjs` is an optional Chrome test for two local web services with synthetic credentials. It requires Playwright and a loopback-only backchannel. Start the Sandbox web process with `node -r ./tests/sso-backchannel.cjs node_modules/next/dist/bin/next start apps/web --hostname 127.0.0.1 --port 3000` and its API at `http://127.0.0.1:4000`. Set `SSO_START_LIVE=1` to reverse the test direction.

Local automated tests use a real PostgreSQL instance and an isolated schema, plus a mock provider and injected webhook sender. They verify application behavior without a real merchant transaction. The security unit tests verify signatures, encryption tampering, URL allowlists, and blocked network ranges. They do not prove remote TLS issuance or actual recipient/provider reachability. Complete a merchant-sandbox checkout and app fulfillment, then a controlled live transaction, before production use. Deployment needs your real domains, merchant credentials, and secure offsite backup destination.

## Live VPS backup and recovery

The live Compose project is `byle-live`. The older `byle-production` project has a separate database and its legacy dump cannot recover Live. Install `deploy/vps/byle-live-backup.sh` as `/usr/local/sbin/byle-live-backup.sh` (root, 0700) and `deploy/vps/byle-live-backup.cron` as `/etc/cron.d/byle-live-backup` (root, 0644). Provision a random 32-byte hex passphrase once in `/root/.byle-live-backup.key` (root, 0600). Escrow it separately from the archives. Never overwrite an existing key.

At 03:37 server time the job streams a custom PostgreSQL dump into GnuPG and verifies the full decrypted archive before publishing it under `/root/backups/byle-live/`. It prunes only its own live archives older than 14 full days. Check `/var/log/byle-live-backup.log` for successful runs. Arrange a separate off-site copy of the encrypted archives.

For a restore drill, set `archive` to the selected live file and `test_container` to an isolated empty PostgreSQL 17 fixture, with no production volume or network access. From a root shell run

```bash
set -o pipefail
gpg --no-options --homedir /root/backups/byle-live/gnupg --batch --pinentry-mode loopback --no-symkey-cache --passphrase-file /root/.byle-live-backup.key --decrypt "$archive" |
  docker exec -i "$test_container" pg_restore --exit-on-error --no-owner --no-acl -U postgres -d postgres
```

Confirm the expected migration version, tables and row counts in the fixture before disposing of it. Keep provider, webhook and notification workers disconnected from all restore fixtures.

## Regression checks in a disposable environment

Use a private, empty PostgreSQL instance and synthetic credentials. Run `npm test`, `npm run typecheck`, `npm run test:integration -w apps/api`, `npm run test:owner -w apps/api`, `npm run test:reports -w apps/api`, `npm run test:telegram -w apps/api` and `npx tsx tests/sso.integration.ts`. After `npm run build`, run `node tests/sso-browser.cjs` with local Chrome and Playwright installed. The owner test verifies concurrent recovery-code consumption and cooldown recovery. The HTTP tests include failure of the activity log during app key rotation and webhook resend.
