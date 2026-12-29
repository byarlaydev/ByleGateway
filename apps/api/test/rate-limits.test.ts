import test from "node:test";
import assert from "node:assert/strict";
import { GatewayRateLimits } from "../src/rate-limits";

const path = (id: number) => "/public/checkout/" + id.toString(16).padStart(64, "0");

test("hosted checkouts behind one proxy cannot consume admin or merchant requests", () => {
  const limits = new GatewayRateLimits();
  // 100 active checkout pages polling every 5 s on the same proxy.
  for (let n = 0; n < 12; n++)
    for (let i = 0; i < 100; i++)
      assert.equal(limits.retryAfter("GET", path(i), "proxy", n * 5000), 0);
  for (let n = 0; n < 600; n++)
    assert.equal(limits.retryAfter("GET", "/admin/overview", "proxy", 55000), 0);
  assert.equal(limits.retryAfter("POST", "/v1/payments", "proxy", 55000), 5);
  assert.equal(limits.retryAfter("GET", "/admin/overview", "proxy", 59999), 1);
  assert.equal(limits.retryAfter("POST", "/v1/payments", "other", 59999), 0);
  assert.equal(limits.retryAfter("GET", path(0), "proxy", 59999), 0);
  assert.equal(limits.retryAfter("GET", "/admin/overview", "proxy", 60000), 0);
});

test("checkout allowance follows a token and is bounded for many distinct tokens", () => {
  const limits = new GatewayRateLimits();
  for (let i = 0; i < 60; i++) assert.equal(limits.retryAfter("GET", path(1), "proxy", 0), 0);
  assert.equal(limits.retryAfter("GET", path(1) + "/", "another-ip", 2000), 58);
  for (let i = 2; i < 11942; i++)
    assert.equal(limits.retryAfter("GET", path(i), "proxy", 2000), 0);
  assert.equal(limits.retryAfter("GET", path(11942), "proxy", 3000), 57);
  assert.equal(limits.retryAfter("GET", "/admin/overview", "proxy", 3000), 0);
  assert.equal(limits.retryAfter("GET", path(1), "proxy", 60000), 0);
});
