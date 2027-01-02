import { BadRequestException, UnauthorizedException } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { db, transaction } from "./db";
import { verifyOwnerMfa } from "./mfa";
import { auditLog } from "./audit";
import { hash } from "./rules";

export async function createOwnerSession(revision: unknown, code?: unknown) {
  if (typeof revision !== "string" || !/^[a-f0-9]{64}$/.test(revision))
    throw new BadRequestException("Invalid credential revision");
  const result = await transaction(async (client) => {
    const factor = await verifyOwnerMfa(client, code);
    if (factor.status === "required") return { mfaRequired: true };
    if (factor.status === "denied") {
      await auditLog("session.mfa_failed", {}, client);
      return null;
    }
    const token = randomBytes(32).toString("hex");
    await client.query(
      "DELETE FROM owner_sessions WHERE expires_at<=now() OR credential_version<>$1",
      [revision],
    );
    await client.query(
      "INSERT INTO owner_sessions(token_hash,credential_version,mfa_version) VALUES($1,$2,$3)",
      [hash(token), revision, factor.version],
    );
    await auditLog("session.created", {}, client);
    return { token };
  });
  if (!result) throw new UnauthorizedException("Invalid verification code");
  return result;
}

export async function currentOwnerSession(token: string, revision: string, requireMfa: boolean) {
  if (!/^[a-f0-9]{64}$/.test(token) || !/^[a-f0-9]{64}$/.test(revision))
    throw new UnauthorizedException();
  const { rowCount } = await db.query(
    `SELECT 1 FROM owner_sessions s JOIN owner_mfa m ON m.id='owner'
     WHERE s.token_hash=$1 AND s.credential_version=$2 AND s.expires_at>now()
       AND (NOT $3::boolean OR NOT m.enabled OR s.mfa_version=m.version)`,
    [hash(token), revision, requireMfa],
  );
  if (!rowCount) throw new UnauthorizedException();
  return { authenticated: true };
}

export function revokeOwnerSession(token: string) {
  return transaction(async (client) => {
    await client.query("DELETE FROM owner_sessions WHERE token_hash=$1", [hash(token)]);
    await auditLog("session.signed_out", {}, client);
    return { revoked: true };
  });
}
