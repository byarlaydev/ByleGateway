// Isolated PostgreSQL schema. No real owner sessions, merchant credentials or HTTP calls.
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { db, schema } from "../apps/api/src/db";
import { sandboxSession } from "../apps/api/src/sandbox-sessions";
import { hash } from "../apps/api/src/rules";

const random = () => randomBytes(32).toString("hex");
const name = "sso_test_" + random().slice(0, 24);
const parent = random(), version = random(), verifier = random();
const issue = () => sandboxSession("issue", version, parent, { challenge: hash(verifier) });
const exchange = (code: string, proof = verifier) =>
  sandboxSession("exchange", version, undefined, { code, verifier: proof });
const check = (token: string) => sandboxSession("check", version, undefined, { token });

async function run() {
  db.options.connectionString = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  db.options.options = "-c search_path=" + name;
  await db.query("CREATE SCHEMA " + name);
  try {
    await db.query(schema);
    Object.assign(process.env, {
      MMPAY_APP_ID: "fixture", MMPAY_SECRET_KEY: "synthetic", MMPAY_PUBLISHABLE_KEY: "pk_test_fixture",
      MMPAY_API_BASE_URL: "http://127.0.0.1:1",
    });
    await db.query("INSERT INTO owner_sessions(token_hash,credential_version) VALUES($1,$2)", [hash(parent), version]);
    await assert.rejects(issue(), { status: 404 });
    process.env.MMPAY_PUBLISHABLE_KEY = "synthetic";
    await assert.rejects(issue(), { status: 403 });
    await db.query("UPDATE owner_mfa SET enabled=true, version=2");
    await assert.rejects(issue(), { status: 401 });
    await db.query("UPDATE owner_sessions SET mfa_version=2,expires_at=now()+interval '5 minutes'");
    const code = (await issue()).code!;
    await assert.rejects(exchange(code, random()), { status: 401 });
    const results = await Promise.allSettled([exchange(code), exchange(code)]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    const success = results.find(r => r.status === "fulfilled")!.value;
    const token = success.token!;
    assert.ok(success.maxAge! > 0 && success.maxAge! <= 300);
    await assert.rejects(exchange(code), { status: 401 });
    await assert.rejects(check(parent), { status: 401 });
    await assert.rejects(sandboxSession("check", random(), undefined, { token }), { status: 401 });
    assert.equal((await check(token)).authenticated, true);
    const expired = (await issue()).code!;
    await db.query("UPDATE sandbox_sessions SET expires_at=now() WHERE token_hash IS NULL");
    await assert.rejects(exchange(expired), { status: 401 });
    await db.query("UPDATE owner_mfa SET version=3");
    await assert.rejects(check(token), { status: 401 });
    await db.query("UPDATE owner_mfa SET version=2");
    await db.query("UPDATE owner_sessions SET expires_at=now()");
    await assert.rejects(check(token), { status: 401 });
    await db.query("UPDATE owner_sessions SET expires_at=now()+interval '4 minutes'");
    const outstanding = (await issue()).code!;
    await sandboxSession("revoke", version, undefined, { token });
    await sandboxSession("revoke", version, undefined, { token });
    await assert.rejects(check(token), { status: 401 });
    await assert.rejects(issue(), { status: 401 });
    await assert.rejects(exchange(outstanding), { status: 401 });
    assert.equal((await db.query("SELECT 1 FROM sandbox_sessions")).rowCount, 0);
    console.log("PASS SSO proof, concurrent exchange, parent expiry, credential changes, MFA revision and revocation");
  } finally {
    await db.query("DROP SCHEMA " + name + " CASCADE");
  }
}
run().finally(() => db.end());
