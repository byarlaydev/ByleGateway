import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { auditLog } from "./audit";
import { transaction } from "./db";
import { hash } from "./rules";
import { webhookHostAllowed } from "./webhook-hosts";
import { approveWebhookUrl, generateWebhookSecret, seal } from "./webhooks";

export function applicationName(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 60 || /[\x00-\x1f\x7f]/.test(value))
    throw new BadRequestException("App name must be 1–60 characters");
  return value.trim();
}

function generateAppKey() {
  return "bg_" + randomBytes(32).toString("hex");
}

// Both owner and MCP creation share the name namespace. Take this lock before
// checking MCP replay keys, including requests made with different tokens.
export async function lockApplicationDirectory(client: PoolClient) {
  await client.query("SELECT pg_advisory_xact_lock(24897103)");
}

export async function insertApplication(
  client: PoolClient, name: string, mcp?: { tokenId: string; requestHash: string },
) {
  const duplicate = await client.query(
    "SELECT 1 FROM apps WHERE deleted_at IS NULL AND lower(btrim(name))=lower($1) LIMIT 1",
    [name],
  );
  if (duplicate.rowCount) throw new ConflictException("Application already exists");
  const key = generateAppKey();
  const { rows: [app] } = await client.query(
    `INSERT INTO apps(id,name,key_hash,key_prefix,mcp_token_id,mcp_request_hash,mcp_sealed_key)
     VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,name,key_prefix,active,created_at`,
    [randomUUID(), name, hash(key), key.slice(0, 11), mcp?.tokenId, mcp?.requestHash, mcp ? seal(key) : null],
  );
  await auditLog("app.created", {
    appId: app.id, name, ...(mcp && { source: "mcp", tokenId: mcp.tokenId }),
  }, client);
  // MCP can expose a prefix only. The owner collects the key separately.
  return mcp ? app : { ...app, key };
}

export function createApplication(value: unknown) {
  const name = applicationName(value);
  return transaction(async (client) => {
    await lockApplicationDirectory(client);
    return insertApplication(client, name);
  });
}

export function rotateAppKey(id: string) {
  return transaction(async (client) => {
    const key = generateAppKey();
    const { rows: [app] } = await client.query(
      `UPDATE apps SET key_hash=$2,key_prefix=$3,active=true,mcp_sealed_key=NULL
       WHERE id=$1 AND deleted_at IS NULL RETURNING id,name,key_prefix,active,created_at`,
      [id, hash(key), key.slice(0, 11)],
    );
    if (!app) throw new NotFoundException();
    await auditLog("app.key_rotated", { appId: id }, client);
    return { ...app, key };
  });
}

export function revokeAppKey(id: string) {
  return transaction(async (client) => {
    const result = await client.query(
      `UPDATE apps SET active=false,mcp_sealed_key=NULL,mcp_webhook_claim_until=NULL,
         mcp_webhook_locked=true WHERE id=$1 AND deleted_at IS NULL RETURNING id`,
      [id],
    );
    if (!result.rowCount) throw new NotFoundException();
    await auditLog("app.revoked", { appId: id }, client);
    return { revoked: true };
  });
}

export async function configureAppWebhook(id: string, value: unknown) {
  // DNS runs outside the transaction. Recheck the current policy under a
  // shared lock before rotating a working signing secret.
  const url = value === "" ? null : await approveWebhookUrl(value);
  const hostname = url ? new URL(url).hostname : null;
  return transaction(async (client) => {
    if (hostname && !(await webhookHostAllowed(hostname, client)))
      throw new ConflictException("This allowlist entry was removed");
    const secret = url ? generateWebhookSecret() : null;
    const { rows: [app] } = await client.query(
      `UPDATE apps SET webhook_url=$2,webhook_secret=$3,mcp_webhook_claim_until=NULL,
         mcp_webhook_locked=true WHERE id=$1 AND deleted_at IS NULL RETURNING id,webhook_url`,
      [id, url, secret ? seal(secret) : null],
    );
    if (!app) throw new NotFoundException();
    await auditLog("app.webhook_updated", { appId: id, hostname }, client);
    return { ...app, secret };
  });
}
