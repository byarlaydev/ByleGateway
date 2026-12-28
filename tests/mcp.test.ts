import assert from "node:assert/strict";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { GET, POST, DELETE } from "../apps/web/app/mcp/route";
import { integrationPrompt } from "../apps/web/lib/integration-prompt";
import { webhookFixture, scenario } from "../apps/web/lib/mcp/fixtures";
import { examples } from "../apps/web/lib/mcp/examples";
import { deliverySignature } from "../apps/api/src/webhooks";
import { paymentInput, assertSame } from "../apps/api/src/rules";

const legacy = "https://gateway.byle.me";
const local = "http://127.0.0.1:3000";
const live = "https://live-gateway.byle.me";
const url = live + "/mcp";
const guideTool = "byle_get_integration_guide";

async function connect(origin = live) {
  const client = new Client({ name: "byle-contract-test", version: "1.0.0" });
  const endpoint = new URL(origin + "/mcp");
  await client.connect(
    new StreamableHTTPClientTransport(endpoint, {
      fetch: async (input, options) => {
        const req = new Request(input, options);
        assert.equal(req.url, endpoint.href);
        req.headers.set("Host", endpoint.host);
        return POST(req);
      },
    }),
  );
  return client;
}

test("MCP client discovers only implementation tools, public resources and the shared prompt", async (t) => {
  const client = await connect();
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "byle_get_code_example",
    guideTool,
    "byle_get_test_fixture",
    "byle_validate_payment_request",
  ]);
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.equal(tool.annotations?.openWorldHint, false);
    assert.ok(tool.outputSchema);
  }
  const { resources } = await client.listResources();
  assert.equal(resources.length, 5);
  for (const { uri } of resources) {
    const { contents } = await client.readResource({ uri });
    const result = await client.callTool({
      name: guideTool,
      arguments: { topic: uri.split("/").pop() },
    });
    assert.equal(contents[0].text, result.structuredContent?.guide);
  }
  const { prompts } = await client.listPrompts();
  assert.deepEqual(
    prompts.map((p) => p.name),
    ["byle_integrate_mmqr"],
  );
  const { messages } = await client.getPrompt({ name: prompts[0].name });
  const prompt = integrationPrompt(live);
  assert.deepEqual(messages[0].content, { type: "text", text: prompt });
  for (const { name } of tools) assert.ok(prompt.includes(name), name);
  for (const name of scenario.options) assert.ok(prompt.includes('"' + name + '"'), name);
  const { structuredContent } = await client.callTool({
    name: guideTool,
    arguments: { topic: "all" },
  });
  const guide = String(structuredContent?.guide);
  assert.ok(guide.includes("POST /v1/payments"));
  assert.ok(!guide.includes(guideTool), "the guide must not send agents back to the same tool");
  assert.doesNotMatch(
    JSON.stringify(messages),
    /github\.com|OWNER_TOKEN|bg_[a-f0-9]{32}|whsec_[a-f0-9]{32}/,
  );
});

test("concurrent MCP requests keep the correct API and logo origins", async (t) => {
  const clients = await Promise.all([connect(local), connect(live), connect(legacy)]);
  t.after(async () => {
    await Promise.all(clients.map((c) => c.close()));
  });
  await Promise.all(
    Array.from({ length: 8 }, async (_, i) => {
      const { structuredContent: result } = await clients[i % clients.length].callTool({
        name: guideTool,
        arguments: {},
      });
      const web = i % clients.length === 0 ? local : live;
      const api = web === local ? "http://127.0.0.1:4000" : "https://live-payment.byle.me";
      assert.equal(result?.apiOrigin, api);
      assert.equal(result?.webOrigin, web);
      assert.ok(String(result?.guide).includes("GATEWAY_URL=" + api + "\n"));
      assert.ok(String(result?.guide).includes(web + "/mmqr-logo.png"));
    }),
  );
});

test("synthetic request validation agrees with the API and warns about duplicate-payment risks", async (t) => {
  const client = await connect();
  t.after(() => client.close());
  const request = { orderId: "order-1049", amount: 25000 };
  const check = (args: Record<string, unknown>) =>
    client.callTool({ name: "byle_validate_payment_request", arguments: args });
  for (const patch of [
    { amount: 0 },
    { amount: 1.2 },
    { amount: "25000" },
    { amount: 100000001 },
    { orderId: "bad id" },
    { currency: "JPY" },
    { description: "x".repeat(201) },
  ]) {
    const bad = { ...request, ...patch };
    assert.throws(() => paymentInput(bad));
    assert.equal((await check({ request: bad })).isError, true);
  }
  for (const amount of [1, 100000000]) {
    const sample = { ...request, amount };
    assert.equal(paymentInput(sample).amount, amount);
    assert.equal((await check({ request: sample })).structuredContent?.outcome, "valid");
  }
  const saved = { amount: "25000", description: "" };
  for (const [patch, outcome] of [
    [{ currency: "MMK", description: "" }, "replay"],
    [{ amount: 25001 }, "conflict"],
    [{ description: "changed" }, "conflict"],
    [{ orderId: "new-id" }, "different_order"],
  ] as const) {
    const sample = { ...request, ...patch };
    const compare = () => assertSame(saved, paymentInput(sample));
    if (outcome === "conflict") assert.throws(compare);
    else if (outcome === "replay") assert.doesNotThrow(compare);
    const result = await check({ request: sample, previous: request });
    assert.equal(result.structuredContent?.outcome, outcome);
    assert.doesNotMatch(JSON.stringify(result), /order-1049/);
  }
  assert.equal((await check({ request, apiKey: "fake" })).isError, true);
});

test("every webhook fixture matches the gateway signer and the example verifier", async (t) => {
  const client = await connect();
  t.after(() => client.close());
  const code = await client.callTool({
    name: "byle_get_code_example",
    arguments: { example: "webhook" },
  });
  assert.equal(code.structuredContent?.code, examples.webhook.code);
  // Execute the checked-in example only. Never run code obtained over MCP.
  const { verifyByleEvent } = await import(
    "data:text/javascript," + encodeURIComponent(examples.webhook.code)
  );
  t.mock.method(Date, "now", () => webhookFixture("success").testClockUnix * 1000);
  for (const name of scenario.options) {
    const fixture = webhookFixture(name);
    const result = await client.callTool({
      name: "byle_get_test_fixture",
      arguments: { scenario: name },
    });
    assert.deepEqual(result.structuredContent, fixture);
    const { deliveries, testSigningKey, savedOrder } = fixture;
    for (const { rawBody, headers } of deliveries) {
      const sig = deliverySignature(testSigningKey, headers["Byle-Timestamp"], rawBody);
      assert.equal(sig === headers["Byle-Signature"], name !== "tampered");
      const verify = () =>
        verifyByleEvent(Buffer.from(rawBody), new Headers(headers), testSigningKey);
      if (name === "stale" || name === "tampered") assert.throws(verify);
      else {
        const event = verify();
        assert.equal(event.data.id, savedOrder.paymentId);
        assert.equal(event.data.orderId, savedOrder.id);
        assert.equal(
          event.data.amount === String(savedOrder.totalKyat),
          name !== "amount_mismatch",
        );
      }
    }
    if (name === "duplicate") {
      assert.equal(deliveries[0].rawBody, deliveries[1].rawBody);
      assert.notEqual(
        deliveries[0].headers["Byle-Signature"],
        deliveries[1].headers["Byle-Signature"],
      );
    }
    if (name === "late_pending" || name === "refunded") {
      assert.deepEqual(
        deliveries.map((d) => JSON.parse(d.rawBody).data.status),
        ["SUCCESS", name === "late_pending" ? "PENDING" : "REFUNDED"],
      );
    }
  }
});

test("published payment example keeps keys server-side and checks the saved order", async (t) => {
  const { bylePayment } = await import(
    "data:text/javascript," + encodeURIComponent(examples.payments.code)
  );
  const { savedOrder } = webhookFixture("success");
  const original = process.env;
  process.env = { ...original, GATEWAY_URL: "https://payments.example.test", GATEWAY_KEY: "dummy" };
  t.after(() => {
    process.env = original;
  });
  const requests: Request[] = [];
  let amount = String(savedOrder.totalKyat);
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    requests.push(new Request(url, options));
    return Response.json({
      id: savedOrder.paymentId,
      order_id: savedOrder.id,
      amount,
      currency: "MMK",
      status: "PENDING",
    });
  });
  for (const action of ["create", "read", "refresh"]) await bylePayment(savedOrder, action);
  const path = "/v1/payments/" + savedOrder.paymentId;
  assert.deepEqual(
    requests.map((r) => [r.method, new URL(r.url).pathname]),
    [
      ["POST", "/v1/payments"],
      ["GET", path],
      ["POST", path + "/refresh"],
    ],
  );
  assert.deepEqual(await requests[0].json(), {
    orderId: savedOrder.id,
    amount: 25000,
    currency: "MMK",
  });
  for (const request of requests) {
    assert.equal(request.headers.get("authorization"), "Bearer dummy");
    assert.equal(request.redirect, "error");
  }
  amount = "25001";
  await assert.rejects(bylePayment(savedOrder, "read"), /mismatch/);
});

test("embedded example hides expired and terminal QR data while allowing late confirmation", async () => {
  const { checkoutState } = await import(
    "data:text/javascript," + encodeURIComponent(examples.checkout.code)
  );
  const payment = {
    status: "PENDING",
    qr: "synthetic",
    checkout_expires_at: new Date(900000).toISOString(),
  };
  assert.equal(checkoutState(payment, 0).seconds, 900);
  assert.equal(checkoutState(payment, 685000).seconds, 215);
  assert.equal(checkoutState(payment, 685000).canDownload, true);
  assert.deepEqual(checkoutState(payment, 900000), {
    seconds: 0,
    canDownload: false,
    qr: null,
    keepChecking: true,
  });
  for (const status of ["SUCCESS", "FAILED", "REFUNDED", "EXPIRED", "CANCELLED", "CREATING"]) {
    const state = checkoutState({ ...payment, status }, 10000);
    assert.equal(state.canDownload, false);
    assert.equal(state.qr, null);
  }
});

test("MCP HTTP rejects invalid origins, credentials, unexpected hosts, large requests and unsupported methods", async () => {
  const post = (headers: Record<string, string>, body = "{}", suffix = "") =>
    POST(
      new Request(url + suffix, {
        method: "POST",
        headers: {
          host: "live-gateway.byle.me",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body,
      }),
    );
  assert.equal((await post({ origin: "https://example.com" })).status, 403);
  assert.equal((await post({ host: "malicious.invalid" })).status, 403);
  assert.equal((await post({ authorization: "Bearer test-only" })).status, 400);
  assert.equal((await post({}, "{}", "?secret=dummy")).status, 400);
  assert.equal((await post({}, " ".repeat(33000))).status, 413);
  assert.equal((await post({}, "{")).status, 400);
  for (const method of ["GET", "DELETE"]) {
    const run = method === "GET" ? GET : DELETE;
    const res = await run(new Request(url, { method, headers: { host: "live-gateway.byle.me" } }));
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
  }
});

test("MCP request limit resets each minute and leaves other addresses available", async (t) => {
  const previous = process.env.TRUST_PROXY;
  process.env.TRUST_PROXY = "true";
  t.after(() => {
    if (previous === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = previous;
  });
  let time = 1000000000000;
  t.mock.method(Date, "now", () => time);
  const send = (ip = "127.0.0.1") =>
    POST(
      new Request(url, {
        method: "POST",
        headers: { host: "live-gateway.byle.me", "x-forwarded-for": ip },
      }),
    );
  for (let i = 0; i < 180; i++) assert.notEqual((await send()).status, 429);
  assert.equal((await send()).status, 429);
  assert.notEqual((await send("127.0.0.2")).status, 429);
  time += 60000;
  assert.notEqual((await send()).status, 429);
});
