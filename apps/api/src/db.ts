import { config } from "dotenv";
import { resolve } from "node:path";
import { Pool, type PoolClient } from "pg";
config({ path: resolve(__dirname, "../../../.env") });
export const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 5000,
});

export async function transaction<T>(run: (client: PoolClient) => Promise<T>) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export const schema = `
CREATE TABLE IF NOT EXISTS apps (
 id uuid PRIMARY KEY, name text NOT NULL, key_hash text UNIQUE NOT NULL,
 key_prefix text NOT NULL, active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS payments (
 id uuid PRIMARY KEY, app_id uuid NOT NULL REFERENCES apps(id), order_id text NOT NULL,
 amount bigint NOT NULL CHECK(amount > 0 AND amount <= 100000000), currency text NOT NULL DEFAULT 'MMK' CHECK(currency = 'MMK'),
 status text NOT NULL DEFAULT 'CREATING' CHECK(status IN ('CREATING','PENDING','SUCCESS','FAILED','EXPIRED','CANCELLED','REFUNDED')),
 qr text, description text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(app_id, order_id)
);
ALTER TABLE apps ADD COLUMN IF NOT EXISTS webhook_url text;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS webhook_secret text;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS checkout_token text UNIQUE;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS checkout_expires_at timestamptz NOT NULL DEFAULT (now() + interval '15 minutes');
ALTER TABLE payments ALTER COLUMN checkout_expires_at SET DEFAULT (now() + interval '15 minutes');
ALTER TABLE payments ADD COLUMN IF NOT EXISTS next_check_at timestamptz NOT NULL DEFAULT (now() + interval '30 seconds');
ALTER TABLE payments ADD COLUMN IF NOT EXISTS check_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS last_error text;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS last_checked_at timestamptz;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS check_lease_until timestamptz;
-- Only freshly inserted, provably unsent payments opt in. Legacy CREATING
-- records may already have reached MyanMyanPay and remain lookup-only.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS dispatch_pending boolean NOT NULL DEFAULT false;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS callback_check_id uuid;
CREATE TABLE IF NOT EXISTS payment_events (
 id uuid PRIMARY KEY, payment_id uuid NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
 kind text NOT NULL, data jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payment_events_payment_idx ON payment_events(payment_id, created_at);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
 id uuid PRIMARY KEY, event_id uuid UNIQUE NOT NULL REFERENCES payment_events(id) ON DELETE CASCADE,
 app_id uuid NOT NULL REFERENCES apps(id) ON DELETE CASCADE, payment_id uuid NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
 url text NOT NULL, secret text NOT NULL, payload text NOT NULL,
 state text NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','DELIVERED','FAILED')),
 attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
 lease_until timestamptz, lease_id uuid, last_status integer, last_error text, created_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz
);
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS lease_id uuid;
CREATE INDEX IF NOT EXISTS webhook_due_idx ON webhook_deliveries(next_attempt_at) WHERE state='PENDING';
CREATE INDEX IF NOT EXISTS payments_due_idx ON payments(next_check_at) WHERE status IN ('CREATING','PENDING');
CREATE INDEX IF NOT EXISTS payments_callback_idx ON payments(next_check_at) WHERE callback_check_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS owner_sessions (
 token_hash text PRIMARY KEY,credential_version text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL DEFAULT(now()+interval '8 hours')
);
CREATE INDEX IF NOT EXISTS owner_sessions_expiry_idx ON owner_sessions(expires_at);
CREATE TABLE IF NOT EXISTS gateway_runtime (id text PRIMARY KEY, last_tick_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS gateway_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
WITH migration AS (
 INSERT INTO gateway_migrations(version) VALUES(11) ON CONFLICT DO NOTHING RETURNING version
)
UPDATE payments SET callback_check_id=gen_random_uuid(),next_check_at=now()
 WHERE status='SUCCESS' AND last_error='Provider lookup failed; retry scheduled'
 AND callback_check_id IS NULL AND EXISTS(SELECT 1 FROM migration);
CREATE TABLE IF NOT EXISTS owner_mfa (
 id text PRIMARY KEY DEFAULT 'owner',
 enabled boolean NOT NULL DEFAULT false, secret text, pending text, pending_until timestamptz,
 recovery jsonb NOT NULL DEFAULT '[]', last_counter integer NOT NULL DEFAULT 0,
 failed_attempts integer NOT NULL DEFAULT 0, blocked_until timestamptz NOT NULL DEFAULT 'epoch',
 version integer NOT NULL DEFAULT 0
);
INSERT INTO owner_mfa(id) VALUES('owner') ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS admin_audit (
 id uuid PRIMARY KEY, action text NOT NULL, detail jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_audit_created_idx ON admin_audit(created_at DESC);
UPDATE payments SET checkout_expires_at=created_at+interval '15 minutes'
 WHERE checkout_expires_at>created_at+interval '15 minutes'
 AND NOT EXISTS(SELECT 1 FROM gateway_migrations WHERE version=4);
ALTER TABLE apps ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
CREATE TABLE IF NOT EXISTS webhook_hosts (
 hostname text PRIMARY KEY CHECK(hostname=lower(hostname) AND length(hostname) BETWEEN 3 AND 253),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mcp_tokens (
 id uuid PRIMARY KEY, token_hash text UNIQUE NOT NULL, prefix text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT (now()+interval '30 days'),
 last_used_at timestamptz, revoked_at timestamptz
);
ALTER TABLE apps ADD COLUMN IF NOT EXISTS mcp_token_id uuid REFERENCES mcp_tokens(id);
ALTER TABLE apps ADD COLUMN IF NOT EXISTS mcp_request_hash text UNIQUE;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS mcp_sealed_key text;
ALTER TABLE mcp_tokens ADD COLUMN IF NOT EXISTS webhooks boolean NOT NULL DEFAULT false;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS mcp_webhook_claim_until timestamptz;
ALTER TABLE apps ADD COLUMN IF NOT EXISTS mcp_webhook_locked boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS mcp_webhook_requests (
 token_id uuid NOT NULL REFERENCES mcp_tokens(id),
 request_hash text NOT NULL, payload_hash text NOT NULL,
 added_host boolean NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (token_id, request_hash)
);
ALTER TABLE owner_sessions ADD COLUMN IF NOT EXISTS mfa_version integer;
CREATE TABLE IF NOT EXISTS sandbox_sessions (
 code_hash text PRIMARY KEY, challenge text NOT NULL, token_hash text UNIQUE,
 owner_hash text NOT NULL REFERENCES owner_sessions(token_hash) ON DELETE CASCADE,
 expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sandbox_sessions_owner_idx ON sandbox_sessions(owner_hash);
CREATE INDEX IF NOT EXISTS sandbox_sessions_expiry_idx ON sandbox_sessions(expires_at);
CREATE TABLE IF NOT EXISTS telegram_settings (
 id integer PRIMARY KEY CHECK(id=1), version integer NOT NULL DEFAULT 0,
 enabled boolean NOT NULL DEFAULT false, token_sealed text, chat_id text,
 statuses text[] NOT NULL DEFAULT ARRAY['SUCCESS','REFUNDED','FAILED','EXPIRED','CANCELLED'],
 last_test_at timestamptz, retry_at timestamptz,
 CHECK (NOT enabled OR (token_sealed IS NOT NULL AND chat_id IS NOT NULL))
);
INSERT INTO telegram_settings(id) VALUES(1) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS telegram_deliveries (
 event_id uuid PRIMARY KEY REFERENCES payment_events(id) ON DELETE CASCADE,
 settings_version integer NOT NULL, state text NOT NULL DEFAULT 'PENDING'
   CHECK(state IN ('PENDING','DELIVERED','FAILED','CANCELLED')),
 attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
 lease_id uuid, lease_until timestamptz, last_error text, delivered_at timestamptz
);
CREATE INDEX IF NOT EXISTS telegram_due_idx ON telegram_deliveries(next_attempt_at) WHERE state='PENDING';
CREATE INDEX IF NOT EXISTS telegram_version_idx ON telegram_deliveries(settings_version,delivered_at DESC);
INSERT INTO gateway_migrations(version) VALUES(1),(2),(3),(4),(5),(6),(7),(8),(9),(10) ON CONFLICT DO NOTHING;
CREATE INDEX IF NOT EXISTS payments_created_idx ON payments(created_at DESC);
`;
