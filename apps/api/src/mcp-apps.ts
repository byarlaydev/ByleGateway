import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { auditLog } from "./audit";
import { db } from "./db";
import { providerMode } from "./provider";
import { hash } from "./rules";
import { seal, unseal } from "./webhooks";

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

export async function listMcpTokens() {
  const { rows } = await db.query(
    `SELECT id,prefix,created_at,expires_at,last_used_at,webhooks FROM mcp_tokens
     WHERE revoked_at IS NULL AND expires_at>now() ORDER BY created_at DESC`,
  );
  return { tokens: rows };
}

export function issueMcpToken(webhooks: unknown = false) {
  if (typeof webhooks !== "boolean") throw new BadRequestException("Invalid webhook permission");
  return transaction(async (client) => {
    const token = "byle_mcp_" + randomBytes(32).toString("hex");
    const id = randomUUID();
    const { rows } = await client.query(
      "INSERT INTO mcp_tokens(id,token_hash,prefix,webhooks) VALUES($1,$2,$3,$4) RETURNING expires_at",
      [id, hash(token), token.slice(0, 17), webhooks],
    );
    await auditLog("mcp.token_created", { tokenId: id, webhooks }, client);
    return { token, expires_at: rows[0].expires_at };
  });
}

export function revokeMcpToken(id: string) {
  return transaction(async (client) => {
    const result = await client.query(
      "UPDATE mcp_tokens SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL",
      [id],
    );
    if (!result.rowCount) throw new NotFoundException("Token unavailable");
    await auditLog("mcp.token_revoked", { tokenId: id }, client);
    return { revoked: true };
  });
}

// The internal endpoints also require the web service credential. Authenticate
// discovery and recheck under a row lock on writes to serialize with revocation.
export async function mcpAccess(token: unknown, client?: PoolClient) {
  if (typeof token !== "string" || !/^byle_mcp_[a-f0-9]{64}$/.test(token))
    throw new UnauthorizedException();
  const { rows } = await (client ?? db).query(
    `SELECT id,webhooks FROM mcp_tokens
     WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>clock_timestamp()` +
      (client ? " FOR UPDATE" : ""),
    [hash(token)],
  );
  if (!rows.length) throw new UnauthorizedException();
  const environment = providerMode();
  if (environment === "unconfigured") throw new ServiceUnavailableException();
  return { tokenId: rows[0].id as string, environment, webhooks: rows[0].webhooks === true };
}

export function applicationName(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 60 || /[\x00-\x1f\x7f]/.test(value))
    throw new BadRequestException("App name must be 1–60 characters");
  return value.trim();
}

export function generateAppKey() {
  return "bg_" + randomBytes(32).toString("hex");
}

export const claimable = `(mcp_sealed_key IS NOT NULL AND active AND deleted_at IS NULL
  AND created_at>clock_timestamp()-interval '1 hour')`;

export function createMcpApplication(token: unknown, body: Record<string, unknown>) {
  return transaction(async (client) => {
    const { tokenId, environment } = await mcpAccess(token, client);
    const name = applicationName(body?.name);
    const request = body.idempotencyKey;
    if (
      typeof request !== "string" ||
      !/^[a-zA-Z0-9_.-]{8,100}$/.test(request) ||
      body.environment !== environment ||
      Object.keys(body).some((field) => !["name", "idempotencyKey", "environment"].includes(field))
    )
      throw new BadRequestException("Invalid application request or environment");

    // Serialize creations across this workspace, including different MCP tokens.
    await client.query("SELECT pg_advisory_xact_lock(24897103)");
    await client.query("UPDATE mcp_tokens SET last_used_at=now() WHERE id=$1", [tokenId]);
    const requestHash = hash(request);
    const { rows: [prior] } = await client.query(
      `SELECT id,name,key_prefix,mcp_token_id,active,deleted_at,${claimable} AS key_claimable
       FROM apps WHERE mcp_request_hash=$1`,
      [requestHash],
    );
    if (prior) {
      if (prior.name !== name || prior.mcp_token_id !== tokenId || !prior.active || prior.deleted_at)
        throw new ConflictException("The creation request conflicts with an existing record");
      return { id: prior.id, keyPrefix: prior.key_prefix, keyClaimable: prior.key_claimable, environment };
    }
    const duplicate = await client.query(
      "SELECT 1 FROM apps WHERE deleted_at IS NULL AND lower(name)=lower($1) LIMIT 1",
      [name],
    );
    if (duplicate.rowCount) throw new ConflictException("Application already exists");
    const quota = await client.query(
      "SELECT 1 FROM apps WHERE mcp_token_id=$1 AND created_at>now()-interval '24 hours' OFFSET 19 LIMIT 1",
      [tokenId],
    );
    if (quota.rowCount) throw new HttpException("Application limit reached", HttpStatus.TOO_MANY_REQUESTS);

    const id = randomUUID();
    const key = generateAppKey();
    const keyPrefix = key.slice(0, 11);
    await client.query(
      `INSERT INTO apps(id,name,key_hash,key_prefix,mcp_token_id,mcp_request_hash,mcp_sealed_key)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [id, name, hash(key), keyPrefix, tokenId, requestHash, seal(key)],
    );
    await auditLog("app.created", { appId: id, name, source: "mcp", tokenId }, client);
    return { id, keyPrefix, keyClaimable: true, environment };
  });
}

export function claimAppKey(id: string) {
  return transaction(async (client) => {
    const { rows: [app] } = await client.query(
      `SELECT key_hash,mcp_sealed_key FROM apps WHERE id=$1 AND ${claimable} FOR UPDATE`,
      [id],
    );
    if (!app) throw new ConflictException("This key is no longer available. Refresh API keys.");
    const key = unseal(app.mcp_sealed_key);
    if (!/^bg_[0-9a-f]{64}$/.test(key) || hash(key) !== app.key_hash)
      throw new ConflictException("Key unavailable. Rotate the key in API keys.");
    await client.query("UPDATE apps SET mcp_sealed_key=NULL WHERE id=$1", [id]);
    await auditLog("app.key_claimed", { appId: id }, client);
    return { key };
  });
}
