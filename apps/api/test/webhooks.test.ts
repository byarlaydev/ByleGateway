import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { db } from "../src/db";
import { normalizeWebhookHost, publicAddress } from "../src/webhook-hosts";
import {
  validateWebhookUrl,
  approveWebhookUrl,
  seal,
  unseal,
  deliverySignature,
} from "../src/webhooks";
test("webhook URLs require approved HTTPS destinations", async (t) => {
  t.mock.method(db, "query", async () => ({ rowCount: 0 }));
  process.env.WEBHOOK_ALLOWED_HOSTS = "payments.example.com";
  assert.equal(
    await validateWebhookUrl("https://payments.example.com/webhook"),
    "https://payments.example.com/webhook",
  );
  for (const url of [
    "http://payments.example.com",
    "https://unapproved.example.com",
    "https://user:pass@payments.example.com",
    "https://payments.example.com:8443",
    "https://payments.example.com/#secret",
    "file:///etc/passwd",
  ])
    await assert.rejects(() => validateWebhookUrl(url));
  for (const address of [
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "192.168.1.1",
    "172.16.0.1",
    "100.64.0.1",
    "0.0.0.0",
  ])
    assert.equal(publicAddress(address, 4), false);
  for (const address of [
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "fc00::1",
    "fe80::1",
    "64:ff9b::a00:1",
  ])
    assert.equal(publicAddress(address, 6), false);
  assert.equal(publicAddress("8.8.8.8", 4), true);
});
test("saving an approved webhook rejects unsafe or unavailable DNS", async (t) => {
  const previous = process.env.WEBHOOK_ALLOWED_HOSTS;
  t.after(() => {
    if (previous === undefined) delete process.env.WEBHOOK_ALLOWED_HOSTS;
    else process.env.WEBHOOK_ALLOWED_HOSTS = previous;
  });
  process.env.WEBHOOK_ALLOWED_HOSTS = "mystore-beryl.vercel.app";
  const dns = (await import("node:dns/promises")).default;
  const url = "https://mystore-beryl.vercel.app/webhooks/byle";
  t.mock.method(dns, "lookup", async () => [{ address: "8.8.8.8", family: 4 }]);
  assert.equal(await approveWebhookUrl(url), url);
  for (const invalid of ["http://store.example/webhook", "https://store.example:8443", "https://user:pass@store.example", "https://store.example/#secret"])
    await assert.rejects(() => approveWebhookUrl(invalid));
  for (const addresses of [[], [{ address: "127.0.0.1", family: 4 }], [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.1", family: 4 }], [{ address: "::1", family: 6 }]]) {
    t.mock.method(dns, "lookup", async () => addresses);
    await assert.rejects(() => approveWebhookUrl(url));
  }
  t.mock.method(dns, "lookup", async () => { throw new Error("ENOTFOUND"); });
  await assert.rejects(() => approveWebhookUrl(url), /Cannot resolve/);
});
test("webhook secrets are authenticated encrypted and signatures cover exact bytes", () => {
  process.env.WEBHOOK_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const secret = "whsec_test",
    a = seal(secret),
    b = seal(secret);
  assert.notEqual(a, b);
  assert.ok(!a.includes(secret));
  assert.equal(unseal(a), secret);
  assert.throws(() => unseal(a.slice(0, -8)));
  const parts = a.split(".");
  parts[2] = (parts[2][0] === "0" ? "1" : "0") + parts[2].slice(1);
  assert.throws(() => unseal(parts.join(".")));
  assert.notEqual(
    deliverySignature(secret, "123", "{}"),
    deliverySignature(secret, "123", "{ }"),
  );
  assert.notEqual(
    deliverySignature(secret, "123", "{}"),
    deliverySignature(secret, "124", "{}"),
  );
});

test("outgoing sender pins vetted DNS and signs the exact body", async (t) => {
  const dns = (await import("node:dns/promises")).default;
  const https = (await import("node:https")).default;
  const { EventEmitter } = await import("node:events");
  const { sendWebhook } = await import("../src/webhooks");
  process.env.WEBHOOK_ALLOWED_HOSTS = "payments.example.com";
  process.env.WEBHOOK_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  t.mock.method(dns, "lookup", async () => [{ address: "8.8.8.8", family: 4 }]);
  const secret = "whsec_sender_check",
    payload = '{"id":"event-1","type":"payment.status_changed"}';
  let requests = 0;
  t.mock.method(
    https,
    "request",
    (
      url: URL,
      options: Record<string, any>,
      callback: (res: unknown) => void,
    ) => {
      requests++;
      assert.equal(url.hostname, "payments.example.com");
      assert.equal(options.family, 4);
      assert.equal(options.rejectUnauthorized, undefined);
      assert.equal(options.headers["Byle-Event-Id"], "event-1");
      assert.equal(
        options.headers["Byle-Signature"],
        deliverySignature(secret, options.headers["Byle-Timestamp"], payload),
      );
      options.lookup(
        url.hostname,
        {},
        (error: unknown, address: string, family: number) => {
          assert.equal(error, null);
          assert.equal(address, "8.8.8.8");
          assert.equal(family, 4);
        },
      );
      const req = Object.assign(new EventEmitter(), {
        setTimeout: () => req,
        destroy: () => req,
        end: (body: string) => {
          assert.equal(body, payload);
          callback({ statusCode: 204, destroy: () => {} });
          return req;
        },
      });
      return req;
    },
  );
  assert.equal(
    await sendWebhook(
      "https://payments.example.com/events",
      seal(secret),
      payload,
      "event-1",
    ),
    204,
  );
  assert.equal(requests, 1);
  t.mock.method(dns, "lookup", async () => [
    { address: "127.0.0.1", family: 4 },
  ]);
  await assert.rejects(() =>
    sendWebhook(
      "https://payments.example.com/events",
      seal(secret),
      payload,
      "event-1",
    ),
  );
  assert.equal(requests, 1);
});

test("dashboard hostnames are exact, canonical names only", () => {
  assert.equal(normalizeWebhookHost(" Hooks.Example.COM "), "hooks.example.com");
  for (const host of [
    undefined, 4, [], "localhost", "api.local", "hooks.localhost", "server.internal",
    "https://example.com", "hooks.example.com:443", "*.example.com", "example.com/path",
    "127.0.0.1", "[::1]", "1.2.3.0xff", "user@example.com", "example.com#frag",
    "api..example.com", "-hooks.example.com", "hooks.example.com.", "a".repeat(64) + ".com",
    "hooks.example.com,other.com", "bad host.com",
  ]) assert.throws(() => normalizeWebhookHost(host));
});

test("a removed dashboard host stops queued attempts before DNS or HTTPS", async (t) => {
  const dns = (await import("node:dns/promises")).default;
  const { sendWebhook } = await import("../src/webhooks");
  let listed = true;
  t.mock.method(db, "query", async () => ({ rowCount: listed ? 1 : 0 }));
  const lookup = t.mock.method(dns, "lookup", async () => [{ address: "8.8.8.8", family: 4 }]);
  const url = "https://hooks.example.com/webhooks/byle";
  assert.equal(await approveWebhookUrl(url), url);
  listed = false;
  await assert.rejects(() => sendWebhook(url, "", "{}", "event"), /allowlist/);
  assert.equal(lookup.mock.callCount(), 1);
});

test("worker checks distinct dashboard hosts once per batch and rechecks DNS for every delivery", async (t) => {
  const { tick } = await import("../src/worker");
  const dns = (await import("node:dns/promises")).default;
  const https = (await import("node:https")).default;
  const { EventEmitter } = await import("node:events");
  const previous = process.env.WEBHOOK_ALLOWED_HOSTS;
  const key = process.env.WEBHOOK_ENCRYPTION_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.WEBHOOK_ALLOWED_HOSTS;
    else process.env.WEBHOOK_ALLOWED_HOSTS = previous;
    if (key === undefined) delete process.env.WEBHOOK_ENCRYPTION_KEY;
    else process.env.WEBHOOK_ENCRYPTION_KEY = key;
  });
  process.env.WEBHOOK_ALLOWED_HOSTS = "configured.example.com";
  process.env.WEBHOOK_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const secret = seal("test");
  const deliveries = [
    "https://hooks.example.com/a",
    "https://hooks.example.com/b",
    "https://other.hooks.example.com/c",
    "https://configured.example.com/d",
    "http://hooks.example.com/e",
  ].map((url, i) => ({ id: i, lease_id: i, event_id: String(i), payload: "{}", url, secret }));
  let listed = true;
  let batch = deliveries.slice(0, 1);
  const checks: string[][] = [], attempts: boolean[][] = [];
  t.mock.method(db, "query", async (sql: string, args: any[]) => {
    if (sql.includes("RETURNING id,lease_id,url")) return { rows: batch };
    if (sql.includes("FROM webhook_hosts")) {
      checks.push(args[0]);
      return { rows: listed ? [{ hostname: "hooks.example.com" }] : [] };
    }
    if (sql.includes("webhook.attempt"))
      attempts.push(JSON.parse(args[0]).map((a: {ok: boolean}) => a.ok));
    return { rows: [] };
  });
  const lookups: string[] = [], sent: string[] = [];
  t.mock.method(dns, "lookup", async (host: string) => {
    lookups.push(host);
    // Same approved host changes to a private IP on its second delivery in a batch.
    return [{ address: lookups.length === 3 ? "127.0.0.1" : "8.8.8.8", family: 4 }];
  });
  t.mock.method(https, "request", (url: URL, _opts: unknown, respond: (response: unknown) => void) => {
    sent.push(url.pathname);
    return Object.assign(new EventEmitter(), {
      end: () => respond({ statusCode: 204, destroy() {} }),
    });
  });
  await tick();
  batch = deliveries;
  await tick();
  listed = false;
  await tick();
  assert.deepEqual(checks, [
    ["hooks.example.com"],
    ["hooks.example.com", "other.hooks.example.com"],
    ["hooks.example.com", "other.hooks.example.com"],
  ]);
  assert.deepEqual(lookups, [
    "hooks.example.com", "hooks.example.com", "hooks.example.com",
    "configured.example.com", "configured.example.com",
  ]);
  assert.deepEqual(sent, ["/a", "/a", "/d", "/d"]);
  assert.deepEqual(attempts, [[true], [true, false, false, true, false], [false, false, false, true, false]]);
});
