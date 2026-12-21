import { ForbiddenException, NotFoundException, UnauthorizedException } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { auditLog } from "./audit";
import { db } from "./db";
import { providerMode } from "./provider";
import { hash } from "./rules";

function credential(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    throw new UnauthorizedException();
  return value;
}

// A Sandbox token is useful only through this service. It never works as a Live
// owner token, and deleting the Live session cascades to every outstanding grant.
export async function sandboxSession(
  action: string, version: unknown, parent: unknown, body?: Record<string, unknown>,
) {
  if (providerMode() !== "live") throw new NotFoundException();
  const revision = credential(version);
  switch (action) {
    case "issue": {
      const code = randomBytes(32).toString("hex");
      const { rows: [session] } = await db.query(
        `WITH current_owner AS (
           SELECT s.token_hash, m.enabled, s.mfa_version=m.version AS verified
           FROM owner_sessions s JOIN owner_mfa m ON m.id='owner'
           WHERE s.token_hash=$1 AND s.credential_version=$2 AND s.expires_at>clock_timestamp()
         ), issued AS (
           INSERT INTO sandbox_sessions(code_hash, challenge, owner_hash, expires_at)
           SELECT $3, $4, token_hash, clock_timestamp()+interval '60 seconds'
           FROM current_owner WHERE enabled AND verified
           RETURNING 1
         )
         SELECT enabled, EXISTS(SELECT 1 FROM issued) AS issued FROM current_owner`,
        [hash(credential(parent)), revision, hash(code), credential(body?.challenge)],
      );
      if (session?.enabled === false) throw new ForbiddenException();
      if (!session?.issued) throw new UnauthorizedException();
      await db.query("DELETE FROM sandbox_sessions WHERE expires_at<=now()");
      return { code };
    }
    case "exchange": {
      const token = randomBytes(32).toString("hex");
      // One atomic transition so only one of two simultaneous exchanges wins.
      const { rows: [session] } = await db.query(
        `UPDATE sandbox_sessions ss SET token_hash=$1, expires_at=s.expires_at
         FROM owner_sessions s JOIN owner_mfa m ON m.id='owner'
         WHERE ss.owner_hash=s.token_hash AND ss.token_hash IS NULL
           AND ss.code_hash=$2 AND ss.challenge=$3 AND ss.expires_at>clock_timestamp()
           AND s.credential_version=$4 AND s.expires_at>clock_timestamp()+interval '1 second'
           AND m.enabled AND s.mfa_version=m.version
         RETURNING floor(extract(epoch FROM ss.expires_at-clock_timestamp()))::int AS ttl`,
        [hash(token), hash(credential(body?.code)), hash(credential(body?.verifier)), revision],
      );
      if (!session || session.ttl < 1) throw new UnauthorizedException();
      await auditLog("session.sandbox_created");
      return { token, maxAge: session.ttl };
    }
    case "check": {
      const { rowCount } = await db.query(
        `SELECT 1 FROM sandbox_sessions ss JOIN owner_sessions s ON ss.owner_hash=s.token_hash
         JOIN owner_mfa m ON m.id='owner'
         WHERE ss.token_hash=$1 AND ss.expires_at>clock_timestamp()
           AND s.credential_version=$2 AND s.expires_at>clock_timestamp()
           AND m.enabled AND s.mfa_version=m.version`,
        [hash(credential(body?.token)), revision],
      );
      if (!rowCount) throw new UnauthorizedException();
      return { authenticated: true };
    }
    case "revoke": {
      const { rowCount } = await db.query(
        `DELETE FROM owner_sessions s USING sandbox_sessions ss
         WHERE ss.owner_hash=s.token_hash AND ss.token_hash=$1 AND s.credential_version=$2`,
        [hash(credential(body?.token)), revision],
      );
      if (rowCount) await auditLog("session.signed_out", { source: "sandbox" });
      return { revoked: true };
    }
    default:
      throw new NotFoundException();
  }
}
