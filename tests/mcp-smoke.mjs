// Usage: node tests/mcp-smoke.mjs https://live-gateway.byle.me/mcp
// No credentials or real order data. Never call a payment endpoint.
import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const endpoint = new URL(process.argv[2] || "http://127.0.0.1:3000/mcp");
const expected = new Map([
  ["https://gateway.byle.me", "https://live-payment.byle.me"],
  ["https://live-gateway.byle.me", "https://live-payment.byle.me"],
  ["http://127.0.0.1:3000", "http://127.0.0.1:4000"],
]);
assert.equal(endpoint.href, endpoint.origin + "/mcp");
assert.ok(endpoint.protocol === "https:" || endpoint.hostname === "127.0.0.1");

const client = new Client({ name: "byle-smoke", version: "1.0.0" });
try {
  await client.connect(new StreamableHTTPClientTransport(endpoint));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 4);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint && !t.annotations.openWorldHint));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError && result.structuredContent, name);
    return result.structuredContent;
  };
  const guide = await call("byle_get_integration_guide");
  const canonical = endpoint.origin === "https://gateway.byle.me" ? "https://live-gateway.byle.me" : endpoint.origin;
  assert.equal(guide.webOrigin, canonical);
  assert.equal(guide.apiOrigin, expected.get(endpoint.origin) ?? endpoint.origin);
  assert.ok(guide.guide.includes("GATEWAY_URL=" + guide.apiOrigin + "\n"));
  const sample = await call("byle_get_code_example", { example: "webhook" });
  assert.ok(sample.code.includes("timingSafeEqual"));
  const fixture = await call("byle_get_test_fixture", { scenario: "duplicate" });
  assert.equal(fixture.deliveries.length, 2);
  assert.equal(fixture.deliveries[0].rawBody, fixture.deliveries[1].rawBody);
  const request = { orderId: "test-0001", amount: 25000 };
  const retry = await call("byle_validate_payment_request", { request, previous: request });
  assert.equal(retry.outcome, "replay");
  const bad = await client.callTool({
    name: "byle_validate_payment_request",
    arguments: { request: { ...request, amount: 0 } },
  });
  assert.equal(bad.isError, true);
  assert.equal((await client.listResources()).resources.length, 5);
  const resource = await client.readResource({ uri: "byle://integration/checkout" });
  assert.ok(resource.contents[0].text.includes("PAYMENT POWERED BY MYANMYANPAY"));
  const prompt = await client.getPrompt({ name: "byle_integrate_mmqr" });
  const instructions = prompt.messages[0].content.text;
  assert.ok(instructions.includes(canonical + "/mcp"));
  assert.ok(instructions.includes("GATEWAY_URL=" + guide.apiOrigin + "\n"));
  for (const tool of tools) assert.ok(instructions.includes(tool.name));
  assert.ok(guide.guide.includes("POST /v1/payments"));
  assert.ok(!guide.guide.includes("byle_get_integration_guide"));
  console.log(
    endpoint.href,
    "passed discovery, 4 tools, invalid input, resources, prompt and host mapping",
  );
} finally {
  await client.close();
}
