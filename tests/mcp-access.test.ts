import assert from "node:assert/strict";
import test from "node:test";
import { POST } from "../apps/web/app/mcp/apps/route";
import { POST as publicPost } from "../apps/web/app/mcp/route";

const host = "live-gateway.byle.me";
const endpoint = "https://" + host + "/mcp/apps";
const tool = "byle_create_application";
const args = { name: "Example", environment: "live", idempotencyKey: "example-create-001" };
const bearer = "Bearer byle_mcp_" + "a".repeat(64);
const body = JSON.stringify({
  jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args },
});

function call(headers: Record<string, string> = {}, payload = body, url = endpoint) {
  return new Request(url, {
    method: "POST",
    headers: {
      host, accept: "application/json, text/event-stream", "content-type": "application/json",
      "mcp-protocol-version": "2025-11-25", ...headers,
    },
    body: payload,
  });
}

test("a public connection, session cookie or app key cannot authorize app creation", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected request"); });
  const result = await publicPost(call({}, body, "https://" + host + "/mcp"));
  assert.match(await result.text(), /not found|unknown tool|isError/i);
  for (const headers of [{}, { cookie: "byle_session=dummy" }, { authorization: "Bearer bg_" + "a".repeat(64) }]) {
    const res = await POST(call(headers));
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate")!, /Bearer/);
    assert.equal(res.headers.get("cache-control"), "no-store");
  }
  assert.equal((await POST(call({ authorization: bearer, origin: "https://example.org" }))).status, 403);
  assert.equal((await POST(call({ authorization: bearer, host: "example.org" }))).status, 403);
  assert.equal((await POST(call({ authorization: bearer }, body, endpoint + "?secret=sample"))).status, 400);
  assert.equal(fetch.mock.callCount(), 0);
});

test("private MCP validates the workspace and sanitizes unexpected API responses", async (t) => {
  let mode = "sandbox", submissions = 0, unexpected = true;
  const id = "4863eb71-6898-43c5-99cb-005b3d41d166";
  const key = "bg_" + "d".repeat(64);
  t.mock.method(globalThis, "fetch", async (input: string, options: RequestInit) => {
    const path = new URL(input).pathname;
    const headers = new Headers(options.headers);
    assert.equal(headers.get("x-byle-mcp-token"), bearer.slice(7));
    assert.equal(headers.has("cookie"), false);
    assert.equal(options.redirect, "error");
    if (path === "/admin/mcp/access") return Response.json({ environment: mode });
    assert.equal(path, "/admin/mcp/applications");
    assert.deepEqual(JSON.parse(String(options.body)), args);
    submissions++;
    const safe = { id, keyPrefix: key.slice(0, 11), environment: mode, keyClaimable: true };
    return Response.json(unexpected ? { ...safe, key } : safe);
  });
  const send = () => POST(call({ authorization: bearer, cookie: "byle_session=dummy" }));
  assert.equal((await send()).status, 503);
  assert.equal(submissions, 0);
  mode = "live";
  const invalid = await (await send()).text();
  assert.ok(invalid.includes("isError") && !invalid.includes(key));
  unexpected = false;
  const valid = await (await send()).text();
  assert.ok(valid.includes(id) && valid.includes("https://" + host + "/?view=keys"));
  assert.ok(!valid.includes(key) && !valid.includes(bearer.slice(7)));
  assert.equal(submissions, 2);
});
