import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Secret, TOTP } from "otpauth";
import { Pool } from "pg";
import { db, schema } from "../src/db";
import { beginMfa, enableMfa, mfaStatus } from "../src/mfa";
import { createOwnerSession } from "../src/owner-sessions";
import { UnauthorizedException } from "@nestjs/common";

async function run() {
  const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  assert.ok(url);
  const admin = new Pool({ connectionString: url });
  const namespace = "byle_owner_" + randomBytes(12).toString("hex");
  const isolated = new URL(url);
  isolated.searchParams.set("options", "-c search_path=" + namespace);
  db.options.connectionString = isolated.toString();
  process.env.MFA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  process.env.WEBHOOK_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  let created = false;
  try {
    await admin.query("CREATE SCHEMA " + namespace);
    created = true;
    assert.equal((await db.query("SELECT current_schema()")).rows[0].current_schema, namespace);
    await db.query(schema);
    await factors();
  } finally {
    await db.end();
    if (created) await admin.query("DROP SCHEMA " + namespace + " CASCADE");
    await admin.end();
  }
}

async function factors() {
  const { secret } = await beginMfa();
  const otp = new TOTP({ secret: Secret.fromBase32(secret) });
  const { codes } = await enableMfa(otp.generate());
  // Hold the first write open so all four requests overlap, even on a local socket.
  await db.query(`CREATE FUNCTION slow_factor() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_sleep(0.08); RETURN NEW; END $$;
    CREATE TRIGGER slow_factor BEFORE UPDATE ON owner_mfa FOR EACH ROW EXECUTE FUNCTION slow_factor()`);
  const login = (code?: string) => createOwnerSession("a".repeat(64), code);
  assert.deepEqual(await login(), { mfaRequired: true });
  const results = await Promise.allSettled(Array.from({ length: 4 }, () => login(codes[0])));
  await db.query("DROP TRIGGER slow_factor ON owner_mfa");
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1, "one use per recovery code across simultaneous requests");
  assert.equal((await mfaStatus()).recoveryRemaining, 7);
  for (const result of results) {
    if (result.status === "rejected") assert.ok(result.reason instanceof UnauthorizedException);
  }
  // Three replays plus two invalid codes trigger the one-minute cooldown.
  for (let i = 0; i < 2; i++) await assert.rejects(login("invalid"), UnauthorizedException);
  await assert.rejects(login(codes[1]), UnauthorizedException);
  assert.equal((await mfaStatus()).recoveryRemaining, 7);
  await db.query("UPDATE owner_mfa SET blocked_until=now()-interval '1 second'");
  await assert.rejects(login("invalid"), UnauthorizedException);
  assert.ok((await login(codes[1])).token);
  assert.equal((await mfaStatus()).recoveryRemaining, 6);

  await db.query("ALTER TABLE admin_audit ADD CONSTRAINT deny_session CHECK (action <> 'session.created') NOT VALID");
  await assert.rejects(login(codes[2]), { code: "23514" });
  assert.equal((await mfaStatus()).recoveryRemaining, 6, "a failed sign-in cannot consume a recovery code");
  await db.query("ALTER TABLE admin_audit DROP CONSTRAINT deny_session");
  assert.ok((await login(codes[2])).token);
  console.log("Owner MFA passed concurrent consumption, cooldown, expiry and session rollback.");
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
