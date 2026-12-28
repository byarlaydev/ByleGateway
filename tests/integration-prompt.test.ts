import assert from "node:assert/strict";
import test from "node:test";
import { integrationGuide, integrationPrompt } from "../apps/web/lib/integration-prompt";

test("the integration prompt uses the matching MCP endpoint and payment API", () => {
  for (const [web, api] of [
    ["http://127.0.0.1:3000", "http://127.0.0.1:4000"],
    ["https://live-gateway.byle.me", "https://live-payment.byle.me"],
    ["https://gateway.example.org", "https://gateway.example.org"],
  ]) {
    const prompt = integrationPrompt(web + "/integration?private=ignored#secret");
    assert.ok(prompt.includes(web + "/mcp"));
    assert.ok(prompt.includes("GATEWAY_URL=" + api + "\n"));
    assert.ok(prompt.includes('byle_get_integration_guide with {"topic":"all"}'));
    assert.ok(prompt.includes("API keys → Webhook allowlist → Add hostname"));
    assert.match(prompt, /without credentials/);
    assert.match(prompt, /synthetic data only/i);
    assert.doesNotMatch(
      prompt,
      /private=ignored|#secret|bg_[a-f0-9]{32}|whsec_[a-f0-9]{32}|OWNER_TOKEN/,
    );
  }
});

test("the standalone guide contains the integration contract without credentials", () => {
  const prompt = integrationGuide("https://gateway.example.org/integration");
  assert.ok(prompt.includes("GATEWAY_URL=https://gateway.example.org\n"));
  for (const contract of [
    "API keys → Add application",
    "API keys → Webhook allowlist → Add hostname",
    "API keys → Keys & webhooks",
    "POST /v1/payments",
    "GET /v1/payments/:id",
    "raw body bytes",
    "constant time",
    "300 seconds",
    "unique constraint",
    "order_id",
    "orderId",
    "REFUNDED",
    "mock payment provider",
    "Do not create real payments",
    "PAYMENT POWERED BY MYANMYANPAY",
    "Download QR",
    "15-minute countdown",
    "unmodified MyanmarPay MMQR logo",
  ])
    assert.ok(prompt.includes(contract), contract);
  assert.ok(!/bg_[a-f0-9]{32,}|whsec_[a-f0-9]{32,}|OWNER_TOKEN/.test(prompt));
});

test("legacy documentation only publishes Live links and keeps test credentials out of Live", () => {
  for (const origin of ["https://gateway.byle.me", "https://payment.byle.me"]) {
    for (const text of [integrationPrompt(origin), integrationGuide(origin)]) {
      assert.match(text, /https:\/\/live-gateway\.byle\.me\/mcp/);
      assert.match(text, /GATEWAY_URL=https:\/\/live-payment\.byle\.me\n/);
      assert.doesNotMatch(text, /https:\/\/(gateway|payment)\.byle\.me|sandbox/i);
      assert.match(text, /never reuse (a )?test/i);
      assert.match(text, /do not create real payments/i);
    }
  }
});
