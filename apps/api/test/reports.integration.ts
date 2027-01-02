import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mock } from "node:test";
import { Pool } from "pg";
import { db, schema } from "../src/db";
import { loadOverview, reportFilters } from "../src/reports";

async function run() {
  const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  assert.ok(url);
  const admin = new Pool({ connectionString: url });
  const namespace = "byle_reports_" + randomBytes(12).toString("hex");
  const isolated = new URL(url);
  isolated.searchParams.set("options", "-c search_path=" + namespace);
  db.options.connectionString = isolated.toString();
  let created = false;
  try {
    await admin.query(`CREATE SCHEMA ${namespace}`);
    created = true;
    assert.equal((await db.query("SELECT current_schema()")).rows[0].current_schema, namespace);
    await db.query(schema);
    await verify();
  } finally {
    await db.end();
    if (created) await admin.query(`DROP SCHEMA ${namespace} CASCADE`);
    await admin.end();
  }
}

async function measured(query: Record<string, string>) {
  const spy = mock.method(db, "query");
  try {
    const report = await loadOverview(reportFilters(query));
    const calls = spy.mock.calls.map(({ arguments: args }) => args as unknown as [string, unknown[]]);
    assert.equal(calls.length, query.search || query.status || query.attention === "true" ? 4 : 3);
    return { report, calls };
  } finally {
    spy.mock.restore();
  }
}

async function verify() {
  const id = randomUUID();
  await db.query("INSERT INTO apps(id,name,key_hash,key_prefix) VALUES($1,'First','hash','prefix')", [id]);
  const small = await measured({});
  assert.equal(small.report.apps[0].payment_count, "0");
  assert.deepEqual(small.report.summary, { total: "0", successful: "0", volume: "0", pending: "0" });
  assert.deepEqual(small.report.activity, Array(7).fill(0));
  assert.ok(small.calls.every(([sql]) => !sql.includes("webhook_deliveries")));

  await db.query(`INSERT INTO payments(id,app_id,order_id,amount,status,created_at,last_error) VALUES
    (gen_random_uuid(),$1,'old',100,'SUCCESS',now()-interval '8 days',NULL),
    (gen_random_uuid(),$1,'earlier',200,'SUCCESS',now()-interval '5 days 1 hour',NULL),
    (gen_random_uuid(),$1,'paid',500,'SUCCESS',now(),NULL),
    (gen_random_uuid(),$1,'stale',300,'PENDING',now()-interval '1 hour',NULL),
    (gen_random_uuid(),$1,'recent',400,'CREATING',now(),NULL),
    (gen_random_uuid(),$1,'error',600,'FAILED',now(),'error')`, [id]);
  // Two separate failed events must not double-count one payment.
  await db.query(`WITH events AS (
      INSERT INTO payment_events(id,payment_id,kind)
      SELECT gen_random_uuid(),id,'test' FROM payments CROSS JOIN generate_series(1,2)
      WHERE order_id='paid' RETURNING id,payment_id
    ) INSERT INTO webhook_deliveries(id,event_id,app_id,payment_id,url,secret,payload,state)
      SELECT gen_random_uuid(),id,$1,payment_id,'https://example.invalid','test','{}','FAILED' FROM events`, [id]);
  await db.query(`WITH extra AS (
      INSERT INTO apps(id,name,key_hash,key_prefix)
      SELECT gen_random_uuid(),'Shop '||n,'hash-'||n,'prefix' FROM generate_series(1,64) n RETURNING id
    ) INSERT INTO payments(id,app_id,order_id,amount,status)
      SELECT gen_random_uuid(),id,'extra-'||n,100,'SUCCESS' FROM extra CROSS JOIN generate_series(1,100) n`);
  await db.query("ANALYZE apps; ANALYZE payments; ANALYZE webhook_deliveries");
  const large = await measured({ limit: "100" });
  assert.equal(large.report.total, 6405);
  assert.equal(large.report.apps.length, 65);
  assert.equal(large.report.apps.find((a) => a.id === id).payment_count, "6");
  assert.ok(large.report.apps.filter((a) => a.id !== id).every((a) => a.payment_count === "100"));
  assert.equal((await measured({ app: id, page: "3", limit: "2" })).report.total, 5);
  assert.equal((await measured({ app: id, status: "SUCCESS" })).report.total, 2);
  assert.equal((await measured({ app: id, search: "PAID" })).report.total, 1);
  const flagged = await measured({ attention: "true", app: id });
  assert.equal(flagged.report.total, 3);
  assert.deepEqual(flagged.report.payments.map((p) => "order_id" in p && p.order_id).sort(), ["error", "paid", "stale"]);
  assert.deepEqual(flagged.report.summary, { total: "5", successful: "2", volume: "700", pending: "2" });
  assert.deepEqual(flagged.report.activity, [0, 200, 0, 0, 0, 0, 500]);
  const page = await measured({ app: id, search: "PAID", status: "SUCCESS", page: "2", limit: "1" });
  assert.equal(page.report.total, 1);
  assert.deepEqual(page.report.payments, []);
  // A stable SQL count alone misses N+1 correlated subplans inside a query.
  for (const [sql, args] of flagged.calls) {
    const { rows } = await db.query("EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) " + sql, args);
    assert.doesNotMatch(JSON.stringify(rows), /"Parent Relationship":"SubPlan"/);
  }
  const stats = large.calls.find(([sql]) => sql.includes(" AS bucket"));
  assert.ok(stats);
  await verifyBucketEdges(stats[0]);
  console.log("Reports passed for 1 and 65 apps, 0 and 6,406 payments, three or four SQL calls, no correlated subplans.");
}

async function verifyBucketEdges(stats: string) {
  // Use the same now() for the fixture and report. Bracket every boundary
  // even when it falls between two microseconds.
  for (const days of [7, 30, 365]) {
    const { rows } = await db.query(`
      WITH payments AS (
        SELECT 'SUCCESS' AS status, NULL::uuid AS app_id, amount,
               now() - (ceil($1::numeric*86400000000*n/7) - delta)*interval '1 microsecond' AS created_at
        FROM generate_series(1,6) n CROSS JOIN (VALUES (1,11),(0,22)) v(delta,amount)
      ) ${stats} ORDER BY bucket`, [days, null]);
    assert.deepEqual(rows.map(row => row.volume), ["11", "33", "33", "33", "33", "33", "22", "198"]);
  }
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
