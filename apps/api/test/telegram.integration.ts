import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mock } from "node:test";
import { Client, Pool } from "pg";
import { db, schema } from "../src/db";
import { cancelPayment, event, reconcile, reconcileCallback } from "../src/payments";
import { seal, unseal } from "../src/webhooks";
import { providerReference } from "../src/provider";
import { tick } from "../src/worker";
import {
  deliverTelegram, queueTelegram, saveTelegram, telegramSettings, testTelegram,
} from "../src/telegram";

async function run() {
  const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  assert.ok(url, "Set DATABASE_URL for the isolated Telegram integration test.");
  const admin = new Pool({ connectionString: url });
  const namespace = "byle_telegram_" + randomBytes(12).toString("hex");
  const isolated = new URL(url);
  isolated.searchParams.set("options", "-c search_path=" + namespace);
  db.options.connectionString = isolated.toString();
  const originalFetch = globalThis.fetch;
  let created = false;
  try {
    await admin.query(`CREATE SCHEMA ${namespace}`);
    created = true;
    assert.equal((await db.query("SELECT current_schema()")).rows[0].current_schema, namespace);
    await db.query(schema);
    await db.query(schema); // An existing deployment runs migrations again.
    await verify();
  } finally {
    globalThis.fetch = originalFetch;
    await db.end();
    if (created) await admin.query(`DROP SCHEMA ${namespace} CASCADE`);
    await admin.end();
  }
}

async function verify() {
  const token = "123456789:" + randomBytes(26).toString("base64url");
  const chatId = "-1001234567890";
  const appId = randomUUID();
  const provider = "https://payments.example.invalid";
  Object.assign(process.env, {
    MMPAY_APP_ID: "integration", MMPAY_SECRET_KEY: "sk_live_fixture",
    MMPAY_PUBLISHABLE_KEY: "pk_test_fixture", MMPAY_API_BASE_URL: provider,
    PUBLIC_API_URL: "https://api.example.invalid",
    WEBHOOK_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
  });

  // Both the provider SDK and Telegram transport use fetch. Intercept every
  // call, including retries, so this suite never contacts either service.
  let status = "SUCCESS", code = 200, cancels = 0;
  const outcomes = new Map<string, string>();
  const messages: { chat_id: string; text: string }[] = [];
  globalThis.fetch = async (input, init) => {
    const endpoint = String(input);
    const body = JSON.parse(String(init?.body));
    if (endpoint === provider + "/payments/handshake") return Response.json({ token: "fixture" });
    if (endpoint === provider + "/payments/cancel") {
      cancels++;
      return Response.json({ orderId: body.orderId, status: "CANCELLED" });
    }
    if (endpoint === provider + "/payments/get") {
      return Response.json({ orderId: body.orderId, amount: 12500, currency: "MMK",
        status: outcomes.get(body.orderId) === "BAD_QR" ? "PENDING" : outcomes.get(body.orderId) ?? status,
        qr: outcomes.get(body.orderId) === "BAD_QR" ? "malformed\u0000" : "PRIVATE_QR" });
    }
    if (endpoint !== `https://api.telegram.org/bot${token}/sendMessage`) throw Error("Unexpected HTTP request");
    messages.push(body);
    if (code === 200) return Response.json({ ok: true, result: { message_id: messages.length } });
    return Response.json({ ok: false, description: token, parameters: { retry_after: 45 } }, { status: code });
  };
  const config = { version: 0, enabled: true, statuses: ["SUCCESS", "REFUNDED", "FAILED"], chatId };
  const state = async (payment: string) => (await db.query(
    `SELECT d.*,e.data->>'to' AS status FROM telegram_deliveries d
     JOIN payment_events e ON e.id=d.event_id WHERE e.payment_id=$1 ORDER BY e.created_at`, [payment],
  )).rows;
  const payment = async (order: string, owner = appId) => {
    const id = randomUUID();
    await db.query(`INSERT INTO payments(id,app_id,order_id,amount,status,description,checkout_token)
      VALUES($1,$2,$3,12500,'PENDING','PRIVATE_DESCRIPTION',$4)`, [id, owner, order, "PRIVATE_CHECKOUT_" + id]);
    return id;
  };
  await db.query("INSERT INTO apps(id,name,key_hash,key_prefix) VALUES($1,$2,'hash','key')", [appId, "Fixture\nStore"]);
  assert.equal((await telegramSettings()).live, false);
  await assert.rejects(saveTelegram({ ...config, token }), /live gateway/);
  process.env.MMPAY_PUBLISHABLE_KEY = "pk_live_fixture";
  await assert.rejects(saveTelegram({ ...config, token, statuses: ["PENDING"] }), /statuses/);
  const saved = await saveTelegram({ ...config, token });
  assert.equal(saved.configured, true);
  assert.equal(saved.live, true);
  assert.ok(!JSON.stringify(saved).includes(token));
  const sealed = (await db.query("SELECT token_sealed FROM telegram_settings")).rows[0].token_sealed;
  assert.notEqual(sealed, token);
  assert.equal(unseal(sealed), token);
  await assert.rejects(saveTelegram(config), /changed/);

  const id = await payment("ORDER-1");
  await Promise.all([reconcile(id), reconcile(id)]);
  const [job] = await state(id);
  assert.equal(job.status, "SUCCESS");
  await queueTelegram(db, [{id: job.event_id, status: "SUCCESS"}]);
  assert.equal((await state(id)).length, 1);
  assert.equal((await telegramSettings()).pending, 1);
  assert.equal(messages.length, 0);

  // The queue remains private and idle if the deployment loses live credentials.
  process.env.MMPAY_PUBLISHABLE_KEY = "pk_test_fixture";
  await queueTelegram(db, [{id: randomUUID(), status: "SUCCESS"}]);
  await deliverTelegram();
  await assert.rejects(testTelegram(saved.version));
  assert.equal(messages.length, 0);
  process.env.MMPAY_PUBLISHABLE_KEY = "pk_live_fixture";

  code = 429;
  await Promise.all([deliverTelegram(), deliverTelegram()]);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].chat_id, chatId);
  assert.match(messages[0].text, /Payment received\n12,500 MMK\nApp: Fixture Store\nOrder: ORDER-1\n.* MMT$/);
  assert.doesNotMatch(messages[0].text, /PRIVATE/);
  const [retry] = await state(id);
  assert.equal(retry.attempts, 1);
  assert.equal(retry.state, "PENDING");
  assert.ok(!JSON.stringify(retry).includes(token));
  const held = await db.query("SELECT retry_at>now()+interval '35 seconds' AS waiting FROM telegram_settings");
  assert.equal(held.rows[0].waiting, true);
  await db.query("UPDATE telegram_deliveries SET next_attempt_at=now()");
  await deliverTelegram();
  assert.equal(messages.length, 1, "Rate limit also blocks newly due messages");
  await db.query("UPDATE telegram_settings SET retry_at=NULL");
  code = 200;
  await Promise.all([deliverTelegram(), deliverTelegram()]);
  const [sent] = await state(id);
  assert.equal(sent.state, "DELIVERED");
  assert.equal(sent.attempts, 2);
  assert.equal(messages.length, 2);
  assert.equal((await telegramSettings()).issue, null);

  status = "REFUNDED";
  await reconcile(id);
  await deliverTelegram();
  assert.match(messages.at(-1)!.text, /Payment refunded/);
  assert.equal((await state(id)).length, 2);
  status = "EXPIRED";
  const filtered = await payment("ORDER-2");
  await reconcile(filtered);
  assert.deepEqual(await state(filtered), []);

  status = "FAILED";
  const failed = await payment("ORDER-3");
  await reconcile(failed);
  code = 403;
  await deliverTelegram();
  assert.equal((await state(failed))[0].state, "FAILED");
  assert.match((await telegramSettings()).issue, /permissions/);
  assert.ok(!JSON.stringify(await telegramSettings()).includes(token));

  const rolledBack = await db.connect();
  try {
    await rolledBack.query("BEGIN");
    const eid = await event(id, "payment.status_changed", { to: "FAILED" }, rolledBack);
    await queueTelegram(rolledBack, [{id: eid, status: "FAILED"}]);
    await rolledBack.query("ROLLBACK");
    assert.equal((await db.query("SELECT * FROM telegram_deliveries WHERE event_id=$1", [eid])).rowCount, 0);
  } finally { rolledBack.release(); }

  status = "SUCCESS";
  const pending = await payment("ORDER-4");
  await reconcile(pending);
  const paused = await saveTelegram({ ...config, version: saved.version, enabled: false });
  assert.equal((await state(pending))[0].state, "CANCELLED");
  code = 200;
  await testTelegram(paused.version);
  assert.match(messages.at(-1)!.text, /Test message/);
  await assert.rejects(testTelegram(paused.version), /wait/);
  const count = messages.length;
  const resumed = await saveTelegram({ ...config, version: paused.version });
  await deliverTelegram();
  assert.equal(messages.length, count);
  const old = await payment("ORDER-5");
  await reconcile(old);
  const changed = await saveTelegram({ ...config, version: resumed.version, chatId: "@new_channel" });
  assert.equal((await state(old))[0].state, "CANCELLED");
  const queued = await payment("ORDER-6");
  await reconcile(queued);
  const removed = await saveTelegram({ version: changed.version }, true);
  assert.equal(removed.configured, false);
  assert.equal(removed.enabled, false);
  assert.equal(removed.chatId, "");
  assert.equal((await state(queued))[0].state, "CANCELLED");
  await deliverTelegram();
  assert.equal(messages.length, count);
  assert.deepEqual([...removed.statuses].sort(), ["CANCELLED","EXPIRED","FAILED","REFUNDED","SUCCESS"]);
  await saveTelegram({ ...config, statuses: removed.statuses, version: removed.version, token });
  status = "EXPIRED";
  await reconcile(await payment("ORDER-7"));
  await deliverTelegram();
  assert.match(messages.at(-1)!.text, /Payment expired/);
  const cancelId = await payment("ORDER-8");
  status = "CANCELLED";
  await cancelPayment(cancelId, appId);
  await cancelPayment(cancelId, appId);
  assert.equal(cancels, 1);
  await deliverTelegram();
  assert.match(messages.at(-1)!.text, /Payment cancelled/);
  assert.equal((await state(cancelId)).length, 1);
  // A successful payment can race a cancellation. The verified lookup wins.
  status = "SUCCESS";
  await cancelPayment(await payment("ORDER-9"), appId);
  await deliverTelegram();
  assert.match(messages.at(-1)!.text, /Payment received/);
  const audit = JSON.stringify((await db.query("SELECT * FROM admin_audit")).rows);
  for (const secret of [chatId, token, sealed, "@new_channel"]) assert.ok(!audit.includes(secret));

  // The test button and verified payment alerts use the same bot. Neither
  // a settings update nor another in-flight job may shorten its cooldown.
  await db.query("UPDATE telegram_settings SET last_test_at=NULL");
  const current = await telegramSettings();
  code = 429;
  await assert.rejects(testTelegram(current.version), /slower/);
  const cooldownPayment = await payment("ORDER-COOLDOWN");
  await reconcile(cooldownPayment);
  code = 200;
  const beforeCooldown = messages.length;
  await deliverTelegram();
  assert.equal(messages.length, beforeCooldown, "A throttled test must delay payment alerts");
  const edited = await saveTelegram({ ...config, statuses: current.statuses.slice().reverse(), version: current.version });
  await deliverTelegram();
  assert.equal(messages.length, beforeCooldown, "Changing filters must preserve the bot cooldown");
  await db.query("UPDATE telegram_settings SET retry_at=NULL,last_test_at=NULL");
  // The test request finishes first with a 45-second hold. A concurrent
  // worker's later, shorter response must not override that deadline.
  code = 429;
  await deliverTelegram(async () => {
    await assert.rejects(testTelegram(edited.version), /slower/);
    return { ok: false, retryable: true, retryAfter: 1, reason: "Throttled" };
  });
  const cooldown = await db.query("SELECT retry_at>now()+interval '35 seconds' AS waiting FROM telegram_settings");
  assert.equal(cooldown.rows[0].waiting, true);
  assert.equal((await state(cooldownPayment))[0].last_error, "Throttled");
  code = 200;
  await db.query("UPDATE telegram_settings SET retry_at=NULL");
  await db.query("UPDATE telegram_deliveries SET next_attempt_at=now() WHERE state='PENDING'");
  await deliverTelegram();
  assert.equal((await state(cooldownPayment))[0].state, "DELIVERED");

  // Measure pg.Client calls so statements inside transactions count too.
  const second = randomUUID();
  await db.query("INSERT INTO apps(id,name,key_hash,key_prefix) VALUES($1,'Second','hash2','key')", [second]);
  for (const owner of [appId, second]) {
    await db.query("UPDATE apps SET webhook_url=$2,webhook_secret=$3 WHERE id=$1",
      [owner, "https://example.invalid/" + owner, seal("secret-" + owner)]);
  }
  async function batch(statuses: string[]) {
    const fixtures = await Promise.all(statuses.map(async (result, i) => {
      const owner = i % 2 ? second : appId;
      const orderId = "batch-" + statuses.length + "-" + i;
      const id = await payment(orderId, owner);
      outcomes.set(providerReference(id), result);
      return { id, orderId, owner, result };
    }));
    await db.query("UPDATE payments SET next_check_at=now() WHERE id=ANY($1::uuid[])", [fixtures.map(f => f.id)]);
    const sent = new Map<string, {url: string; key: string; payload: string; eventId: string}>();
    const spy = mock.method(Client.prototype, "query");
    try {
      await tick(async (url, key, payload, eventId) => {
        const { data } = JSON.parse(payload);
        sent.set(data.id, { url, key, payload, eventId });
        return data.status === "FAILED" ? 503 : 204;
      });
    } finally { spy.mock.restore(); }
    for (const { id, orderId, owner, result } of fixtures) {
      const hook = sent.get(id);
      if (result === "UNKNOWN" || result === "BAD_QR") {
        assert.equal(hook, undefined);
        assert.deepEqual(await state(id), []);
        assert.equal((await db.query("SELECT check_attempts FROM payments WHERE id=$1", [id])).rows[0].check_attempts, 1);
        continue;
      }
      assert.ok(hook);
      assert.equal(hook.url, "https://example.invalid/" + owner);
      assert.equal(unseal(hook.key), "secret-" + owner);
      const message = JSON.parse(hook.payload);
      assert.equal(message.id, hook.eventId);
      assert.deepEqual(message.data, { id, orderId, amount: "12500", currency: "MMK", status: result });
      assert.equal((await state(id))[0].event_id, hook.eventId);
      const delivery = (await db.query("SELECT state FROM webhook_deliveries WHERE event_id=$1", [hook.eventId])).rows[0];
      assert.equal(delivery.state, result === "FAILED" ? "PENDING" : "DELIVERED");
    }
    return spy.mock.callCount();
  }
  const one = await batch(["SUCCESS"]);
  const five = await batch(["SUCCESS", "FAILED", "CANCELLED", "EXPIRED", "SUCCESS"]);
  assert.ok(one > 0);
  assert.equal(five, one, "reconciliation and webhook SQL must scale by batch, not payment");
  await batch(["UNKNOWN", "BAD_QR", "SUCCESS"]);

  // Even an old settled payment must be checked again when a signed callback
  // arrives. Simulate a failed immediate lookup and one failed worker attempt.
  const refundId = await payment("late-refund");
  await db.query("UPDATE payments SET status='SUCCESS',created_at=now()-interval '90 days' WHERE id=$1", [refundId]);
  outcomes.set(providerReference(refundId), "UNKNOWN");
  await assert.rejects(reconcileCallback(refundId), /Unknown provider/);
  const refund = async () => (await db.query(
    "SELECT *,next_check_at>now() AS waiting FROM payments WHERE id=$1", [refundId],
  )).rows[0];
  const queuedRefund = await refund();
  assert.equal(queuedRefund.status, "SUCCESS");
  assert.ok(queuedRefund.callback_check_id);
  const refundEvents: string[] = [];
  const runRetry = async () => {
    await db.query("UPDATE payments SET next_check_at=now() WHERE id=$1", [refundId]);
    await tick(async (_url, _secret, payload, eventId) => {
      if (JSON.parse(payload).data.id === refundId) refundEvents.push(eventId);
      return 204;
    });
  };
  await runRetry();
  const deferred = await refund();
  assert.equal(deferred.check_attempts, 1);
  assert.equal(deferred.callback_check_id, queuedRefund.callback_check_id);
  assert.equal(deferred.waiting, true);
  assert.deepEqual(await state(refundId), []);
  outcomes.set(providerReference(refundId), "REFUNDED");
  await runRetry();
  await reconcileCallback(refundId);
  await runRetry();
  assert.equal((await refund()).status, "REFUNDED");
  assert.equal((await refund()).callback_check_id, null);
  assert.equal((await refund()).last_error, null);
  assert.equal((await state(refundId)).length, 1);
  assert.deepEqual(refundEvents, [(await state(refundId))[0].event_id]);
  console.log("Late refund passed with durable retries and a single webhook and Telegram job.");
  console.log(`Worker passed for one and five payments with ${one} SQL statements per tick.`);
  console.log("Telegram integration passed with synthetic provider and bot responses.");
}

run().catch((error) => { console.error(error); process.exitCode = 1; });
