import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { GET as hosted } from "../apps/web/app/api/checkout/[token]/route";
import { GET as admin, POST } from "../apps/web/app/api/[...path]/route";
import { checkoutRetryAt } from "../apps/web/lib/checkout-window";

test("checkout proxy preserves Retry-After without relaying browser credentials or IP headers", async t => {
  const token = "b".repeat(64);
  const request = new Request("https://test.invalid/api/checkout/" + token, { headers: {
    "X-Forwarded-For": "192.0.2.3", Authorization: "Bearer fake", Cookie: "fake=1",
  }});
  const call = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).pathname, "/public/checkout/" + token);
    assert.equal(init.headers, undefined);
    assert.equal(init.redirect, "error");
    return Response.json({ message: "Retry later" }, { status: 429, headers: { "Retry-After": "43" } });
  });
  const response = await hosted(request, { params: Promise.resolve({ token }) });
  assert.equal(call.mock.callCount(), 1);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("retry-after"), "43");
  const now = Date.parse("2026-11-04T12:00:00Z");
  assert.equal(checkoutRetryAt(response.status, response.headers.get("retry-after"), now), now + 43000);
  assert.equal(checkoutRetryAt(429, null, now), now + 60000);
  assert.equal(checkoutRetryAt(429, "invalid", now), now + 60000);
  assert.equal(checkoutRetryAt(503, new Date(now + 30000).toUTCString(), now), now + 30000);
  assert.equal(checkoutRetryAt(200, "25", now), 0);
});

test("only an authenticated GET can read a current payment through the dashboard proxy", async t => {
  const old = process.env;
  process.env = { ...old, BYLE_SSO_WORKSPACE: "", OWNER_PASSWORD: "only-for-this-test",
    OWNER_TOKEN: "a".repeat(64), API_ORIGIN: "http://api.invalid" };
  t.after(() => { process.env = old; });
  const path = "/admin/payments/00000000-0000-0000-0000-000000000001/current";
  const ctx = { params: Promise.resolve({ path: path.slice(1).split("/") }) };
  const url = "https://test.invalid/api" + path;
  const headers = { origin: "https://test.invalid", host: "test.invalid", cookie: "byle_session=" + "1".repeat(64) };
  let reads = 0;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + "a".repeat(64));
    if (input.endsWith("/admin/sessions/current")) return Response.json({ authenticated: true });
    assert.equal(input, "http://api.invalid" + path);
    assert.equal(init.method, "GET");
    reads++;
    return Response.json({ status: "SUCCESS" });
  });
  assert.equal((await admin(new NextRequest(url), ctx)).status, 401);
  assert.equal((await POST(new NextRequest(url, { method: "POST", headers }), ctx)).status, 404);
  const result = await admin(new NextRequest(url, { headers }), ctx);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal((await result.json()).status, "SUCCESS");
  assert.equal(reads, 1);
});
