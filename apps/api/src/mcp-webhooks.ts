import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from "@nestjs/common";
import type { PoolClient } from "pg";
import { auditLog } from "./audit";
import { transaction } from "./db";
import { mcpAccess } from "./mcp-apps";
import { uuid } from "./payments";
import { hash } from "./rules";
import { normalizeWebhookHost, webhookAddresses, webhookHostAllowed } from "./webhook-hosts";
import { approveWebhookUrl, generateWebhookSecret, seal, unseal } from "./webhooks";

// Only an owner can collect the secret. Keep the encrypted signing key in place
// after collection because the delivery worker still needs it.
export const webhookClaimable = `(active AND deleted_at IS NULL AND webhook_secret IS NOT NULL
  AND mcp_webhook_claim_until IS NOT NULL AND mcp_webhook_claim_until>clock_timestamp())`;

export function claimWebhookSecret(id: string) {
  return transaction(async (client) => {
    const { rows: [app] } = await client.query(
      `UPDATE apps SET mcp_webhook_claim_until=NULL WHERE id=$1 AND ${webhookClaimable}
       RETURNING webhook_secret`, [id],
    );
    if (!app) throw new ConflictException("This signing secret is no longer available. Refresh API keys.");
    const secret = unseal(app.webhook_secret);
    await auditLog("app.webhook_secret_claimed", { appId: id }, client);
    return { secret };
  });
}

async function authorize(token: unknown, mode: unknown, client?: PoolClient) {
  const access = await mcpAccess(token, client);
  if (!access.webhooks) throw new ForbiddenException("Webhook setup permission required");
  if (mode !== access.environment) throw new BadRequestException("Incorrect workspace");
  return access;
}

async function addHost(client: PoolClient, tokenId: string, hostname: string, replay: boolean) {
  if (await webhookHostAllowed(hostname, client)) return false;
  if (replay) throw new ConflictException("This allowlist entry was removed");

  // A workspace-wide addition must never resume another app's disabled delivery.
  // Only the owner can restore a destination removed during this token's lifetime.
  const blocked = await client.query(
    `SELECT 1 WHERE
       EXISTS(SELECT 1 FROM apps WHERE starts_with(webhook_url, $1)) OR
       EXISTS(SELECT 1 FROM webhook_deliveries WHERE state='PENDING' AND starts_with(url, $1)) OR
       EXISTS(SELECT 1 FROM admin_audit WHERE action='webhook_host.removed'
              AND detail->>'hostname'=$2 AND created_at>=(SELECT created_at FROM mcp_tokens WHERE id=$3))`,
    ["https://" + hostname + "/", hostname, tokenId],
  );
  if (blocked.rowCount) throw new ConflictException("Restore this hostname from the dashboard");
  const quota = await client.query(
    `SELECT 1 FROM mcp_webhook_requests WHERE token_id=$1 AND added_host
     AND created_at>now()-interval '24 hours' LIMIT 1 OFFSET 19`, [tokenId],
  );
  if (quota.rowCount) throw new HttpException("Hostname limit reached", HttpStatus.TOO_MANY_REQUESTS);
  const added = await client.query(
    "INSERT INTO webhook_hosts(hostname) VALUES($1) ON CONFLICT DO NOTHING", [hostname],
  );
  if (added.rowCount)
    await auditLog("webhook_host.added", { hostname, source: "mcp", tokenId }, client);
  return Boolean(added.rowCount);
}

async function configure(
  client: PoolClient, tokenId: string, appId: string, url: string, replay: boolean,
) {
  const { rows: [app] } = await client.query(
    `SELECT webhook_url,mcp_webhook_locked,${webhookClaimable} AS claimable FROM apps
     WHERE id=$1 AND mcp_token_id=$2 AND active AND deleted_at IS NULL FOR UPDATE`,
    [appId, tokenId],
  );
  if (!app) throw new NotFoundException("Application unavailable");
  if (app.mcp_webhook_locked) throw new ConflictException("Webhook is managed by the owner");
  if (app.webhook_url === url) return Boolean(app.claimable);
  if (app.webhook_url || replay) throw new ConflictException("Webhook has changed");

  await client.query(
    `UPDATE apps SET webhook_url=$2,webhook_secret=$3,
      mcp_webhook_claim_until=clock_timestamp()+interval '1 hour' WHERE id=$1`,
    [appId, url, seal(generateWebhookSecret())],
  );
  await auditLog("app.webhook_updated", {
    appId, hostname: new URL(url).hostname, source: "mcp", tokenId,
  }, client);
  return true;
}

export async function mcpWebhook(
  token: unknown,
  operation: "add" | "configure",
  body: Record<string, unknown>,
) {
  await authorize(token, body?.environment);
  const request = body.idempotencyKey;
  const fields = operation === "add" ? ["hostname"] : ["appId", "url"];
  if (
    typeof request !== "string" || !/^[a-zA-Z0-9_.-]{8,100}$/.test(request) ||
    Object.keys(body).some((k) => !["environment", "idempotencyKey", ...fields].includes(k))
  ) throw new BadRequestException("Invalid webhook request");

  // Resolve DNS before reserving a connection. Check both authorization and the
  // current host policy again in the transaction that records the retry key.
  let target: { appId: string; url: string } | undefined;
  let hostname: string;
  if (operation === "configure") {
    if (typeof body.appId !== "string" || typeof body.url !== "string" ||
        !/^https:\/\/[^/\\@?#\s]+(?:\/[^?#\\\s]*)?$/i.test(body.url))
      throw new BadRequestException("Use a public HTTPS URL without credentials, query or fragment");
    const appId = uuid(body.appId).toLowerCase();
    const url = await approveWebhookUrl(body.url);
    hostname = normalizeWebhookHost(new URL(url).hostname);
    target = { appId, url };
  } else {
    hostname = normalizeWebhookHost(body.hostname);
    await webhookAddresses(hostname);
  }
  const requestHash = hash(request);
  const payloadHash = hash(JSON.stringify([operation, hostname, target]));
  return transaction(async (client) => {
    const { tokenId, environment } = await authorize(token, body.environment, client);
    const { rows: [prior] } = await client.query(
      "SELECT payload_hash FROM mcp_webhook_requests WHERE token_id=$1 AND request_hash=$2",
      [tokenId, requestHash],
    );
    if (prior && prior.payload_hash !== payloadHash)
      throw new ConflictException("Request ID already used with different details");

    let added = false;
    let result;
    if (target) {
      if (!(await webhookHostAllowed(hostname, client)))
        throw new ConflictException("This allowlist entry was removed");
      const secretClaimable = await configure(client, tokenId, target.appId, target.url, !!prior);
      result = { environment, appId: target.appId, hostname, secretClaimable };
    } else {
      added = await addHost(client, tokenId, hostname, !!prior);
      result = { environment, hostname };
    }
    if (!prior) {
      await client.query(
        `INSERT INTO mcp_webhook_requests(token_id, request_hash, payload_hash, added_host)
         VALUES($1,$2,$3,$4)`, [tokenId, requestHash, payloadHash, added],
      );
    }
    await client.query("UPDATE mcp_tokens SET last_used_at=now() WHERE id=$1", [tokenId]);
    return result;
  });
}
