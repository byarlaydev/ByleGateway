import { providerReference } from "../src/provider";
import { createServer } from "node:http";
import { createHmac, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { db, schema } from "../src/db";
import { tick } from "../src/worker";
import { unseal, deliverySignature } from "../src/webhooks";

async function run() {
  const migrationUrl =
    process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  const adminDb = new Pool({ connectionString: migrationUrl });
  db.options.connectionString = migrationUrl;
  const namespace = "byle_test_" + randomBytes(8).toString("hex");
  await adminDb.query(`CREATE SCHEMA ${namespace}`);
  db.options.options = `-c search_path=${namespace}`;
  await db.query(schema);
  const databaseUrl = new URL(migrationUrl!);
  databaseUrl.searchParams.set("options", `-c search_path=${namespace}`);
  const secret = randomBytes(32).toString("hex");
  const owner = randomBytes(32).toString("hex");
  const encryption = randomBytes(32).toString("hex");
  Object.assign(process.env, {
    MMPAY_APP_ID: "integration",
    MMPAY_PUBLISHABLE_KEY: "pk_test_integration",
    MMPAY_SECRET_KEY: secret,
    MMPAY_API_BASE_URL: "http://127.0.0.1:4401",
    PUBLIC_API_URL: "http://127.0.0.1:4402",
    WEBHOOK_ENCRYPTION_KEY: encryption,
    WEBHOOK_ALLOWED_HOSTS: "payments.example.com",
  });
  const records = new Map<
    string,
    {
      orderId: string;
      amount: number;
      status: string;
      currency: string;
      qr: string;
    }
  >();
  let creates = 0;
  let createReply: (record: { orderId: string }) => Promise<object> = async (record) => record;
  let beforeLookupReply: ((orderId: string) => Promise<void>) | undefined;
  const appIds: string[] = [];
  const mock = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const signature = createHmac("sha256", secret)
      .update(`${req.headers["x-mmpay-nonce"]}.${raw}`)
      .digest("hex");
    if (signature !== req.headers["x-mmpay-signature"]) {
      res.writeHead(401).end();
      return;
    }
    const body = JSON.parse(raw);
    res.setHeader("Content-Type", "application/json");
    if (req.url?.endsWith("sandbox-handshake")) {
      res.end(JSON.stringify({ token: "integration-token" }));
      return;
    }
    if (req.url?.endsWith("sandbox-create")) {
      creates++;
      const record = {
        orderId: body.orderId,
        amount: body.amount,
        status: "PENDING",
        currency: "MMK",
        qr: "TEST-EMVCO-NOT-A-REAL-PAYMENT",
      };
      assert.match(body.orderId, /^[a-f0-9]{32}$/);
      records.set(body.orderId, record);
      res.end(JSON.stringify(await createReply(record)));
      return;
    }
    const record = records.get(body.orderId);
    if (!record) {
      res.writeHead(404).end("{}");
      return;
    }
    await beforeLookupReply?.(body.orderId);
    res.end(JSON.stringify(record));
  });
  await new Promise<void>((resolve) => mock.listen(4401, "127.0.0.1", resolve));
  const server = spawn(
    process.execPath,
    ["--require", resolve(__dirname, "public-dns.cjs"), resolve(__dirname, "../dist/main.js")],
    {
      env: {
        ...process.env,
        PORT: "4402",
        DATABASE_URL: databaseUrl.toString(),
        WORKER_ENABLED: "false",
        CHECKOUT_ORIGIN: "http://127.0.0.1:3000",
        WEBHOOK_ALLOWED_HOSTS: "payments.example.com",
        WEBHOOK_ENCRYPTION_KEY: encryption,
        OWNER_TOKEN: owner,
        MMPAY_APP_ID: "integration",
        MMPAY_PUBLISHABLE_KEY: "pk_test_integration",
        MMPAY_SECRET_KEY: secret,
        MMPAY_API_BASE_URL: "http://127.0.0.1:4401",
        PUBLIC_API_URL: "http://127.0.0.1:4402",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let logs = "";
  server.stdout.on("data", (c) => (logs += c));
  server.stderr.on("data", (c) => (logs += c));
  const request = async (
    path: string,
    key = owner,
    method = "GET",
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    const response = await fetch(`http://127.0.0.1:4402${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        if ((await request("/health")).status === 200) break;
      } catch {}
      if (attempt === 49) throw new Error("API did not start: " + logs);
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal((await request("/admin/overview", "invalid")).status, 401);
    const startup = (await request("/admin/setup", owner)).body;
    assert.equal(startup.database, true);
    assert.equal(startup.worker, false);
    assert.equal(startup.providerVerified, false);
    assert.equal(startup.lastVerifiedCallback, null);
    const revision = randomBytes(32).toString("hex");
    const session = await request("/admin/sessions", owner, "POST", {
      credentialVersion: revision,
    });
    assert.equal(session.status, 201);
    const sessionHeaders = {
      "x-owner-session": session.body.token,
      "x-credential-version": revision,
    };
    assert.equal(
      (
        await request(
          "/admin/sessions/current",
          owner,
          "GET",
          undefined,
          sessionHeaders,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await request("/admin/sessions/current", owner, "GET", undefined, {
          ...sessionHeaders,
          "x-credential-version": "0".repeat(64),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await request(
          "/admin/sessions/current",
          owner,
          "DELETE",
          undefined,
          sessionHeaders,
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await request(
          "/admin/sessions/current",
          owner,
          "GET",
          undefined,
          sessionHeaders,
        )
      ).status,
      401,
    );
    const a = await request("/admin/apps", owner, "POST", {
      name: "Integration check A",
    });
    assert.equal(a.status, 201);
    appIds.push(a.body.id);
    const b = await request("/admin/apps", owner, "POST", {
      name: "Integration check B",
    });
    assert.equal(b.status, 201);
    appIds.push(b.body.id);
    // If the activity log is unavailable, a failed rotation must leave the
    // working key intact. Otherwise the only copy of its replacement is lost.
    await db.query("ALTER TABLE admin_audit ADD CONSTRAINT unavailable CHECK (action <> 'app.key_rotated')");
    assert.equal((await request("/admin/apps/" + a.body.id + "/rotate-key", owner, "POST")).status, 500);
    await db.query("ALTER TABLE admin_audit DROP CONSTRAINT unavailable");
    assert.equal((await request("/v1/payments/" + a.body.id, a.body.key)).status, 404,
      "existing key remains valid after failed rotation");
    assert.equal((await request("/admin/apps", owner, "POST", { name: "  INTEGRATION check a " })).status, 409,
      "an ambiguous app name would break app-specific reports");
    for (const [path, method] of [
      ["/admin/telegram", "GET"], ["/admin/telegram", "POST"],
      ["/admin/telegram", "DELETE"], ["/admin/telegram/test", "POST"],
    ]) assert.equal((await request(path, a.body.key, method)).status, 401);
    const alerts = await request("/admin/telegram");
    assert.equal(alerts.body.live, false);
    assert.equal(alerts.body.enabled, false);
    assert.equal((await request("/admin/telegram", owner, "POST", { version: 0 })).status, 409);
    const input = {
      orderId: "integration-order",
      amount: 25000,
      description: "Self-check",
    };
    const duplicate = await Promise.all(
      Array.from({ length: 4 }, () =>
        request("/v1/payments", a.body.key, "POST", input),
      ),
    );
    assert.ok(duplicate.every((r) => r.status === 201));
    assert.equal(new Set(duplicate.map((r) => r.body.id)).size, 1);
    assert.equal(creates, 1);
    const payment = duplicate[0].body;
    const appPath = `/admin/apps/${a.body.id}`;
    const removeApp = () => request(appPath, owner, "DELETE", { name: a.body.name });
    assert.equal((await removeApp()).status, 409, "pending payment blocks deletion");
    assert.equal(Date.parse(payment.checkout_expires_at) - Date.parse(payment.created_at), 15 * 60 * 1000);
    assert.ok(records.has(providerReference(payment.id)));
    const merchant = () => request(`/v1/payments/${payment.id}`, a.body.key);
    const hosted = () => request("/public/checkout/" + payment.checkout_url.split("/").pop(), "");
    const qr = records.get(providerReference(payment.id))!.qr;
    assert.equal((await merchant()).body.qr, qr);
    assert.equal((await hosted()).body.qr, qr);
    await db.query("UPDATE payments SET created_at=now()-interval '16 minutes' WHERE id=$1", [payment.id]);
    assert.equal((await merchant()).body.qr, null);
    assert.equal((await hosted()).body.qr, null);
    await db.query("UPDATE payments SET created_at=$2 WHERE id=$1", [payment.id, payment.created_at]);
    assert.equal(
      (
        await request("/v1/payments", a.body.key, "POST", {
          ...input,
          amount: 999,
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await request("/v1/payments", a.body.key, "POST", {
          orderId: "bad",
          amount: -1,
        })
      ).status,
      400,
    );
    assert.equal(
      (await request(`/v1/payments/${payment.id}`, b.body.key)).status,
      404,
    );
    assert.equal((await request(`/v1/payments/${payment.id}/cancel`, b.body.key, "POST")).status, 404);
    assert.equal(
      (await request(`/v1/payments/${payment.id}/refresh`, b.body.key, "POST"))
        .status,
      404,
    );
    const other = await request("/v1/payments", b.body.key, "POST", input);
    assert.equal(other.status, 201);
    assert.notEqual(other.body.id, payment.id);
    const callback = {
      orderId: providerReference(payment.id),
      status: "SUCCESS",
      amount: 25000,
      currency: "MMK",
    };
    assert.equal(
      (await request("/webhooks/mmpay", "", "POST", callback)).status,
      401,
    );
    const nonce = Date.now().toString();
    const sig = createHmac("sha256", secret)
      .update(`${nonce}.${JSON.stringify(callback)}`)
      .digest("hex");
    const headers = { "x-mmpay-nonce": nonce, "x-mmpay-signature": sig };
    assert.equal(
      (await request("/webhooks/mmpay", "", "POST", callback, headers)).status,
      200,
    );
    assert.equal(
      (await request(`/v1/payments/${payment.id}`, a.body.key)).body.status,
      "PENDING",
      "callback must not override authoritative pending status",
    );
    assert.equal(
      (
        await request(`/admin/apps/${a.body.id}/webhook`, owner, "POST", {
          url: "http://127.0.0.1/internal",
        })
      ).status,
      400,
    );
    // public-dns.cjs supplies synthetic DNS answers in the child API.
    const hostPath = "/admin/webhook-hosts";
    const hostname = "hooks.example.com";
    const envHost = { hostname: "payments.example.com", source: "environment" };
    const changeHost = (method: "POST" | "DELETE", host = hostname, key = owner) =>
      request(hostPath, key, method, { hostname: host });
    const saveEndpoint = () =>
      request(appPath + "/webhook", owner, "POST", { url: `https://${hostname}/byle` });
    assert.equal((await request(hostPath, a.body.key)).status, 401);
    assert.equal((await changeHost("POST", hostname, a.body.key)).status, 401);
    assert.deepEqual((await request(hostPath)).body.hosts, [envHost]);
    assert.equal((await changeHost("POST", envHost.hostname)).status, 409);
    assert.equal((await changeHost("DELETE", envHost.hostname)).status, 409);
    for (const invalid of [
      "",
      "*.example.com",
      "https://hooks.example.com/path",
      "127.0.0.1",
      "private.example.com",
    ]) {
      assert.equal((await changeHost("POST", invalid)).status, 400);
    }
    assert.equal((await saveEndpoint()).status, 400, "unlisted endpoint");
    const added = await changeHost("POST", hostname.toUpperCase());
    assert.ok([200, 201].includes(added.status));
    assert.deepEqual(
      new Set(added.body.hosts),
      new Set([envHost, { hostname, source: "dashboard" }]),
    );
    assert.deepEqual((await request(hostPath)).body.hosts, added.body.hosts);
    assert.equal((await changeHost("POST")).status, 409, "case-insensitive duplicate");
    assert.equal((await changeHost("DELETE", hostname, a.body.key)).status, 401);
    assert.equal((await saveEndpoint()).status, 201);
    const removed = await changeHost("DELETE");
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body.hosts, [envHost]);
    assert.deepEqual((await request(hostPath)).body.hosts, [envHost]);
    assert.equal((await changeHost("DELETE")).status, 404);
    assert.equal((await saveEndpoint()).status, 400, "removed host cannot be reused");
    const hostAudit = (await request("/admin/audit")).body.entries
      .filter((entry: { action: string }) => entry.action.startsWith("webhook_host."))
      .map((entry: { action: string; detail: { hostname: string } }) => [entry.action, entry.detail.hostname]);
    assert.deepEqual(hostAudit, [
      ["webhook_host.removed", hostname],
      ["webhook_host.added", hostname],
    ]);
    const hook = await request(
      `/admin/apps/${a.body.id}/webhook`,
      owner,
      "POST",
      { url: "https://payments.example.com/byle" },
    );
    assert.equal(hook.status, 201);
    assert.ok(hook.body.secret.startsWith("whsec_"));
    records.get(providerReference(payment.id))!.status = "SUCCESS";
    assert.equal(
      (await request("/webhooks/mmpay", "", "POST", callback, headers)).status,
      200,
    );
    assert.equal(
      (await request(`/v1/payments/${payment.id}`, a.body.key)).body.status,
      "SUCCESS",
    );
    const detailPath = `/admin/payments/${payment.id}/current`;
    assert.equal((await request(detailPath, a.body.key)).status, 401);
    const detail = await request(detailPath);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.id, payment.id);
    assert.equal(detail.body.status, "SUCCESS");
    assert.equal(detail.body.app_id, a.body.id);
    records.get(providerReference(payment.id))!.status = "PENDING";
    await request("/webhooks/mmpay", "", "POST", callback, headers);
    assert.equal(
      (await request(`/v1/payments/${payment.id}`, a.body.key)).body.status,
      "SUCCESS",
    );
    const checkoutToken = payment.checkout_url.split("/").pop();
    const publicPayment = await request(
      `/public/checkout/${checkoutToken}`,
      "",
    );
    assert.equal(publicPayment.status, 200);
    assert.equal(publicPayment.body.amount, "25000");
    assert.equal(publicPayment.body.qr, null);
    assert.equal((await merchant()).body.qr, null);
    assert.deepEqual(Object.keys(publicPayment.body).sort(), [
      "amount", "app_name", "checkout_expires_at", "currency", "description", "mode", "order_id", "qr", "status",
    ]);
    const {rows:[created]} = await db.query('SELECT created_at FROM payments WHERE id=$1',[payment.id]);
    assert.equal(Date.parse(publicPayment.body.checkout_expires_at)-new Date(created.created_at).getTime(),15*60000);
    await db.query("UPDATE payments SET created_at=now()-interval '16 minutes' WHERE id=$1",[payment.id]);
    const closed = await request(`/public/checkout/${checkoutToken}`, '');
    assert.equal(closed.body.qr,null,'Expired display must not expose QR');
    await db.query('UPDATE payments SET created_at=$2 WHERE id=$1',[payment.id,created.created_at]);
    assert.ok(!("id" in publicPayment.body));
    assert.ok(!("app_id" in publicPayment.body));
    assert.equal((await request("/public/checkout/guess", "")).status, 404);
    const { rows: queued } = await db.query(
      "SELECT * FROM webhook_deliveries WHERE payment_id=$1",
      [payment.id],
    );
    assert.equal(
      queued.length,
      1,
      "repeated callbacks must not queue duplicate events",
    );
    assert.notEqual(queued[0].secret, hook.body.secret);
    assert.equal(unseal(queued[0].secret), hook.body.secret);
    assert.equal((await removeApp()).status, 409, "pending webhook blocks deletion");
    let sent = 0;
    await tick(async (_url, encrypted, payload, eventId) => {
      sent++;
      const timestamp = "1730000000";
      assert.equal(
        deliverySignature(unseal(encrypted), timestamp, payload),
        createHmac("sha256", hook.body.secret)
          .update(`${timestamp}.${payload}`)
          .digest("hex"),
      );
      assert.equal(JSON.parse(payload).id, eventId);
      return 503;
    });
    assert.equal(sent, 1);
    const setup = (await request("/admin/setup", owner)).body;
    assert.equal(setup.worker, true);
    assert.equal(setup.providerVerified, true);
    assert.ok(Date.parse(setup.lastVerifiedCallback));
    assert.equal(
      (
        await db.query("SELECT attempts FROM webhook_deliveries WHERE id=$1", [
          queued[0].id,
        ])
      ).rows[0].attempts,
      1,
    );
    assert.equal(
      (await request(`/admin/deliveries/${queued[0].id}/resend`, owner, "POST"))
        .status,
      200,
    );
    await tick(async () => 204);
    assert.equal(
      (
        await db.query("SELECT state FROM webhook_deliveries WHERE id=$1", [
          queued[0].id,
        ])
      ).rows[0].state,
      "DELIVERED",
    );
    // Simulate a process dying after claiming a delivery; expired leases must recover.
    await db.query(
      "UPDATE webhook_deliveries SET state='PENDING',lease_until=now()-interval '1 minute',next_attempt_at=now() WHERE id=$1",
      [queued[0].id],
    );
    await tick(async () => 204);
    assert.equal(
      (
        await db.query("SELECT state FROM webhook_deliveries WHERE id=$1", [
          queued[0].id,
        ])
      ).rows[0].state,
      "DELIVERED",
    );
    const resend = () => request(`/admin/deliveries/${queued[0].id}/resend`, owner, "POST");
    const deliveryHistory = () => request(`/admin/payments/${payment.id}/events`);
    const delivery = async () => (await deliveryHistory()).body.deliveries[0];
    // A failed audit write must leave the prior delivery and timeline intact.
    const originalHistory = (await deliveryHistory()).body;
    await db.query("ALTER TABLE admin_audit ADD CONSTRAINT fail_resend CHECK(action<>'delivery.resend') NOT VALID");
    assert.equal((await resend()).status, 500);
    await db.query("ALTER TABLE admin_audit DROP CONSTRAINT fail_resend");
    const unchanged = (await deliveryHistory()).body;
    assert.deepEqual(unchanged.deliveries, originalHistory.deliveries);
    assert.equal(unchanged.events.length, originalHistory.events.length);

    // A timed-out worker can still return after the owner manually
    // resends. Its completion must leave the fresh attempt untouched.
    assert.equal((await resend()).status, 200);
    const reset = await delivery();
    assert.equal(reset.last_status, null);
    assert.equal(reset.delivered_at, null);
    const resendStatuses: number[] = [];
    await tick(async () => {
      resendStatuses.push((await resend()).status);
      await db.query("UPDATE webhook_deliveries SET lease_until=now()-interval '1 minute' WHERE id=$1", [queued[0].id]);
      resendStatuses.push((await resend()).status);
      return 204;
    });
    assert.deepEqual(resendStatuses, [409, 200]);
    const requeued = await delivery();
    assert.equal(requeued.state, "PENDING");
    assert.equal(requeued.attempts, 0);
    for (let i = 0; i < 10; i++) {
      await db.query(
        "UPDATE webhook_deliveries SET next_attempt_at=now() WHERE id=$1",
        [queued[0].id],
      );
      await tick(async () => 503);
    }
    assert.equal(
      (
        await db.query("SELECT state FROM webhook_deliveries WHERE id=$1", [
          queued[0].id,
        ])
      ).rows[0].state,
      "FAILED",
    );
    const timeline = await request(`/admin/payments/${payment.id}/events`);
    assert.ok(
      timeline.body.events.some(
        (e: { kind: string }) => e.kind === "payment.status_changed",
      ),
    );
    assert.ok(
      timeline.body.deliveries.some(
        (d: { state: string }) => d.state === "FAILED",
      ),
    );
    assert.ok(!JSON.stringify(timeline.body).includes(hook.body.secret));
    const attention = await request("/admin/overview?attention=true&days=7");
    assert.ok(
      attention.body.payments.some((p: { id: string }) => p.id === payment.id),
    );
    records.get(providerReference(other.body.id))!.status = "SUCCESS";
    await db.query("UPDATE payments SET next_check_at=now() WHERE id=$1", [
      other.body.id,
    ]);
    await tick(async () => 204);
    assert.equal(
      (await request(`/v1/payments/${other.body.id}`, b.body.key)).body.status,
      "SUCCESS",
      "worker recovers payment without callback",
    );
    await db.query(
      "INSERT INTO payments(id,app_id,order_id,amount,status) SELECT gen_random_uuid(),$1,'report-'||n,100,'SUCCESS' FROM generate_series(1,1100) n",
      [a.body.id],
    );
    const report = await request(`/admin/overview?app=${a.body.id}&limit=25`);
    assert.equal(report.body.payments.length, 25);
    assert.equal(report.body.total, 1101);
    assert.equal(report.body.summary.volume, "135000");
    assert.equal(
      (await request(`/admin/overview?app=${a.body.id}&limit=25&page=45`)).body
        .payments.length,
      1,
    );
    // An invalid filter is not an export. A search value or unrelated query
    // parameter can be private and should never be copied into the audit log.
    const badExport = await request("/admin/payments/export?days=5");
    assert.equal(badExport.status, 400);
    assert.equal((await request("/admin/payments/export?app=all&app=other")).status, 400);
    assert.equal((await request("/admin/overview?search=first&search=second")).status, 400);
    const privateCsv = await fetch(
      "http://127.0.0.1:4402/admin/payments/export?search=private-query&extra=private-parameter",
      { headers: { Authorization: "Bearer " + owner } },
    );
    assert.equal(privateCsv.status, 200);
    await privateCsv.text();
    const exports = (await request("/admin/audit")).body.entries
      .filter((entry: { action: string }) => entry.action === "payments.exported");
    assert.equal(exports.length, 1);
    assert.doesNotMatch(JSON.stringify(exports), /private-query|private-parameter/);
    const csv = await fetch(
      `http://127.0.0.1:4402/admin/payments/export?app=${a.body.id}`,
      { headers: { Authorization: `Bearer ${owner}` } },
    );
    assert.equal(csv.status, 200);
    const lines = (await csv.text()).trim().split("\n");
    assert.equal(lines.length, 1102);
    assert.equal(new Set(lines.slice(1)).size, 1101, "a tied timestamp must not skip or duplicate rows across batches");
    const flagged = await fetch(
      `http://127.0.0.1:4402/admin/payments/export?app=${a.body.id}&attention=true`,
      { headers: { Authorization: `Bearer ${owner}` } },
    );
    assert.equal(flagged.status, 200);
    const flaggedLines = (await flagged.text()).trim().split("\n");
    assert.equal(flaggedLines.length, 2);
    assert.ok(flaggedLines[1].includes(input.orderId));
    const rotated = await request(
      `/admin/apps/${a.body.id}/rotate-key`,
      owner,
      "POST",
    );
    assert.equal(rotated.status, 201);
    assert.equal(rotated.body.id, a.body.id);
    assert.equal(
      (await request(`/v1/payments/${payment.id}`, a.body.key)).status,
      401,
    );
    a.body.key = rotated.body.key;
    assert.equal(
      (await request(`/v1/payments/${payment.id}`, a.body.key)).status,
      200,
    );
    records.get(providerReference(payment.id))!.amount = 1;
    assert.equal(
      (await request(`/v1/payments/${payment.id}/refresh`, a.body.key, "POST"))
        .status,
      409,
    );
    assert.equal(
      (await request(`/admin/apps/${a.body.id}/key`, owner, "DELETE")).status,
      200,
    );
    assert.equal(
      (await request(`/v1/payments/${payment.id}`, a.body.key)).status,
      401,
    );
    const overview = await request("/admin/overview");
    assert.ok(!JSON.stringify(overview.body).includes(a.body.key));
    assert.ok(!JSON.stringify(overview.body).includes("key_hash"));

    // Revoking keeps the app manageable. Deleting it removes access permanently.
    assert.ok(overview.body.apps.some((app: { id: string }) => app.id === a.body.id));
    const deleted = await removeApp();
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.deleted, true);
    assert.equal((await removeApp()).status, 404);
    assert.equal((await request(appPath + "/rotate-key", owner, "POST")).status, 404);
    assert.equal(
      (await request(appPath + "/webhook", owner, "POST", { url: "" })).status,
      404,
    );
    assert.equal((await request(appPath + "/key", owner, "DELETE")).status, 404);
    assert.equal(
      (await request(`/admin/deliveries/${queued[0].id}/resend`, owner, "POST")).status,
      409,
    );
    const { rows: [retained] } = await db.query(
      "SELECT deleted_at,active,webhook_url,webhook_secret FROM apps WHERE id=$1",
      [a.body.id],
    );
    assert.ok(retained.deleted_at);
    assert.equal(retained.active, false);
    assert.equal(retained.webhook_url, null);
    assert.equal(retained.webhook_secret, null);
    const after = await request("/admin/overview");
    assert.deepEqual(after.body.apps.map((app: { id: string }) => app.id), [b.body.id]);
    assert.equal(after.body.total, overview.body.total);
    assert.deepEqual(after.body.summary, overview.body.summary);
    const history = await request(`/admin/overview?search=${payment.id}`);
    assert.equal(history.body.payments[0].app_name, a.body.name);
    const events = await request(`/admin/payments/${payment.id}/events`);
    assert.equal(events.body.deliveries[0].id, queued[0].id);
    assert.equal(events.body.deliveries[0].state, "FAILED");
    assert.equal(events.body.deliveries[0].can_resend, false);
    const secrets = await db.query(
      "SELECT secret FROM webhook_deliveries WHERE app_id=$1 AND secret<>''",
      [a.body.id],
    );
    assert.equal(secrets.rowCount, 0);

    // An active app requires an owner and its own exact confirmation, even after retries.
    const otherPath = `/admin/apps/${b.body.id}`;
    const confirm = { name: b.body.name };
    assert.equal((await request(otherPath, b.body.key, "DELETE", confirm)).status, 401);
    assert.equal((await request(otherPath, owner, "DELETE", {})).status, 400);
    assert.equal(
      (await request(otherPath, owner, "DELETE", { name: b.body.name.toLowerCase() })).status,
      400,
    );
    const removeOther = () => request(otherPath, owner, "DELETE", confirm);

    // Abort only the dispatch claim, as if the process died after recording
    // the reservation. The merchant can retry the same order safely.
    const create = (orderId: string) => request("/v1/payments", b.body.key, "POST", { ...input, orderId });
    const attempts = creates;
    await db.query(`
      CREATE FUNCTION stop_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'dispatch interrupted'; END; $$;
      CREATE TRIGGER stop_dispatch BEFORE INSERT ON payment_events
        FOR EACH ROW WHEN (NEW.kind='provider.create_started') EXECUTE FUNCTION stop_dispatch();
    `);
    for (const order of ["resume", "abandoned", "cancel-before-dispatch"])
      assert.equal((await create(order)).status, 500);
    await db.query("DROP TRIGGER stop_dispatch ON payment_events");
    assert.equal(creates, attempts);
    const reservation = async (order: string) => (await db.query(
      "SELECT * FROM payments WHERE app_id=$1 AND order_id=$2", [b.body.id, order],
    )).rows[0];
    const reserved = await reservation("resume");
    assert.equal(reserved.dispatch_pending, true);
    const retried = await Promise.all([create("resume"), create("resume")]);
    assert.ok(retried.every(r => r.body.id === reserved.id && !("dispatch_pending" in r.body)));
    assert.equal(creates, attempts + 1);
    assert.equal((await reservation("resume")).status, "PENDING");
    assert.deepEqual((await db.query(
      "SELECT kind FROM payment_events WHERE payment_id=$1 ORDER BY kind", [reserved.id],
    )).rows.map(row => row.kind), ["payment.created", "provider.create_completed", "provider.create_started"]);
    records.get(providerReference(reserved.id))!.status = "SUCCESS";
    const cancelled = await reservation("cancel-before-dispatch");
    assert.equal((await request(`/v1/payments/${cancelled.id.toUpperCase()}/cancel`, b.body.key, "POST")).body.status, "CANCELLED");
    assert.equal((await create("cancel-before-dispatch")).body.status, "CANCELLED");
    await db.query("UPDATE payments SET next_check_at=now() WHERE order_id IN ('resume','abandoned')");
    await tick(async () => 204);
    assert.equal((await reservation("resume")).status, "SUCCESS");
    assert.equal((await create("abandoned")).body.status, "FAILED");
    assert.equal(creates, attempts + 1, "abandoned or cancelled reservations must stay closed");

    await db.query(
      "INSERT INTO payments(id,app_id,order_id,amount,description,status,next_check_at) VALUES(gen_random_uuid(),$1,'creating-test',$2,$3,'CREATING',now())",
      [b.body.id, input.amount, input.description],
    );
    await tick(async () => 204);
    assert.equal((await create("creating-test")).body.status, "CREATING");
    assert.equal(creates, attempts + 1, "legacy or ambiguous requests stay lookup-only");
    assert.equal((await removeOther()).status, 409, "payment creation blocks deletion");
    assert.equal((await request(`/v1/payments/${other.body.id}`, b.body.key)).status, 200);
    await db.query(
      "UPDATE payments SET status='FAILED' WHERE app_id=$1 AND order_id='creating-test'",
      [b.body.id],
    );
    // A suspect creation response must never publish a QR or dispatch twice.
    // Only the later authoritative lookup may establish the outcome.
    for (const [order, change] of Object.entries({
      currency: { currency: "USD" },
      malformed: { qr: { data: "bad" } },
      whitespace: { qr: "  " },
      amount: { amount: [input.amount] },
      decimal: { amount: input.amount + ".00000000000001" },
      terminal: { status: "FAILED" },
    })) {
      createReply = async (record) => ({ ...record, ...change });
      const before = creates;
      assert.equal((await create(order)).status, 503, order);
      const { body: retry } = await create(order);
      assert.equal(retry.status, "CREATING");
      assert.equal(retry.qr, null);
      assert.equal(creates, before + 1);
      const reference = providerReference(retry.id);
      const record = records.get(reference)!;
      const refresh = () => request(`/v1/payments/${retry.id}/refresh`, b.body.key, "POST");
      if (order === "amount" || order === "decimal") {
        records.set(reference, Object.assign({}, record, change));
        assert.equal((await refresh()).status, 409);
        records.set(reference, record);
      }
      record.status = "SUCCESS";
      assert.equal((await refresh()).body.status, "SUCCESS");
    }
    // A verified callback can finish while the create response is in flight.
    // Neither a late QR nor an ambiguous failure should overwrite its result.
    for (const lateQr of ["STALE_CREATE_QR", null]) {
      const status = lateQr ? "PENDING" : "SUCCESS";
      createReply = async (record) => {
        Object.assign(records.get(record.orderId)!, { status, qr: "VERIFIED_QR" });
        const body = { orderId: record.orderId, status };
        const nonce = Date.now().toString();
        const signature = createHmac("sha256", secret).update(nonce + "." + JSON.stringify(body)).digest("hex");
        const callback = await request("/webhooks/mmpay", "", "POST", body, {
          "x-mmpay-nonce": nonce, "x-mmpay-signature": signature,
        });
        assert.equal(callback.status, 200);
        return { ...record, status: "PENDING", qr: lateQr };
      };
      const { body: settled } = await create(lateQr ? "late-qr" : "late-error");
      assert.equal(settled.status, status);
      assert.equal(settled.qr, lateQr ? "VERIFIED_QR" : null);
      assert.equal(settled.last_error, null);
      records.get(providerReference(settled.id))!.status = "SUCCESS";
      assert.equal((await request(`/v1/payments/${settled.id}/refresh`, b.body.key, "POST")).body.qr, null);
    }
    // Simulate another worker reclaiming the payment while the first is
    // waiting for its provider response. Neither result may clear its lease.
    createReply = async (record) => record;
    for (const result of ["FAILED", "UNKNOWN"]) {
      const { body: claimed } = await create("stale-" + result);
      const reference = providerReference(claimed.id);
      const current = () => request(`/v1/payments/${claimed.id}`, b.body.key);
      const refresh = () => request(`/v1/payments/${claimed.id}/refresh`, b.body.key, "POST");
      const record = records.get(reference)!;
      record.status = result;
      await db.query("UPDATE payments SET next_check_at=now() WHERE id=$1", [claimed.id]);
      let reclaimed = false;
      beforeLookupReply = async (orderId) => {
        if (orderId !== reference) return;
        reclaimed = true;
        await db.query("UPDATE payments SET check_lease_until=now()+interval '2 minutes' WHERE id=$1", [claimed.id]);
      };
      await tick(async () => 204);
      beforeLookupReply = undefined;
      assert.ok(reclaimed);
      const open = (await current()).body;
      assert.equal(open.status, "PENDING");
      assert.equal(open.check_attempts, 0);
      assert.equal(open.last_error, null);
      assert.ok(open.check_lease_until);
      record.status = "SUCCESS";
      assert.equal((await refresh()).body.status, "SUCCESS");
    }
    const retries = await Promise.all([removeOther(), removeOther()]);
    assert.deepEqual(retries.map((result) => result.status).sort(), [200, 404]);
    assert.equal((await request(`/v1/payments/${other.body.id}`, b.body.key)).status, 401);
    assert.equal((await request("/v1/payments", b.body.key, "POST", input)).status, 401);
    assert.deepEqual((await request("/admin/overview")).body.apps, []);
    const audit = await request("/admin/audit");
    const deletions = audit.body.entries
      .filter((entry: { action: string }) => entry.action === "app.deleted")
      .map((entry: { detail: { appId: string } }) => entry.detail.appId);
    assert.deepEqual(deletions.sort(), [a.body.id, b.body.id].sort());
    console.log("App deletion passed for active and revoked keys, blocked operations and retained history.");
    console.log(
      "Integration passed: signed provider requests, PostgreSQL persistence, concurrent idempotency, isolation, validation, signed callbacks, authoritative status, monotonic transitions, amount mismatch, revocation, and secret redaction, hosted checkout privacy, automatic reconciliation, encrypted webhook outbox, retry exhaustion, expired lease recovery, event history, key rotation, full-database totals, pagination, and CSV export.",
    );
  } finally {
    server.kill("SIGTERM");
    mock.closeAllConnections();
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    if (appIds.length) {
      await db.query("DELETE FROM payments WHERE app_id=ANY($1::uuid[])", [
        appIds,
      ]);
      await db.query("DELETE FROM apps WHERE id=ANY($1::uuid[])", [appIds]);
    }
    await db.end();
    await adminDb.query(`DROP SCHEMA ${namespace} CASCADE`);
    await adminDb.end();
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
