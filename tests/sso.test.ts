import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { GET, POST } from "../apps/web/app/sso/[action]/route";
import { POST as proxy } from "../apps/web/app/api/[...path]/route";
import { liveOrigin, sandboxOrigin } from "../apps/web/lib/sso";

const secret = "4".repeat(64);
const auth = { authorization: "Bearer " + secret };
const ctx = (action: string) => ({ params: Promise.resolve({ action }) });
function request(url: string, headers = {}, body?: object) {
  return new NextRequest(url, {
    headers: { host: new URL(url).host, ...headers },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
}
function workspace(role = "") {
  process.env.BYLE_SSO_WORKSPACE = role;
  process.env.BYLE_SSO_SECRET = role ? secret : "";
  process.env.OWNER_TOKEN = "1".repeat(64);
  process.env.OWNER_PASSWORD = "test-credentials-only";
}

test("SSO routes are disabled by default and never accept a different workspace or host", async () => {
  workspace();
  const start = sandboxOrigin + "/sso/start";
  assert.equal((await GET(request(start), ctx("start"))).status, 404);
  workspace("live");
  assert.equal((await GET(request(start), ctx("start"))).status, 404);
  assert.equal((await GET(request(liveOrigin + "/sso/start"), ctx("start"))).status, 404);
  assert.equal((await GET(request(liveOrigin + "/sso/authorize?challenge=x"), ctx("authorize"))).status, 400);
});

test("browser handoff binds a private verifier and drops external redirects and filters", async (t) => {
  workspace("sandbox");
  const start = await GET(request(sandboxOrigin + "/sso/start?view=keys&return=https://example.org&app=private"), ctx("start"));
  const verifier = start.cookies.get("__Host-byle_flow")!.value;
  const challenge = createHash("sha256").update(verifier).digest("hex");
  assert.equal(start.headers.get("location"), liveOrigin + "/sso/authorize?challenge=" + challenge + "&view=keys");
  assert.equal(start.headers.get("referrer-policy"), "no-referrer");
  assert.equal(start.headers.get("cache-control"), "no-store");
  const flow = start.headers.get("set-cookie")!;
  assert.ok(!flow.includes("Domain=") && flow.includes("Secure") && flow.includes("HttpOnly"));
  const code = "a".repeat(64);
  const complete = sandboxOrigin + "/sso/complete?code=" + code + "&view=https://example.org";
  const submit = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, liveOrigin + "/sso/session");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("authorization"), auth.authorization);
    assert.deepEqual(JSON.parse(String(init.body)), { action: "exchange", code, verifier });
    return Response.json({ token: "2".repeat(64), maxAge: 134 });
  });
  const missing = await GET(request(complete), ctx("complete"));
  assert.equal(missing.headers.get("location"), sandboxOrigin + "/sign-in-error");
  assert.equal(submit.mock.callCount(), 0);
  const result = await GET(request(complete, { cookie: "__Host-byle_flow=" + verifier }), ctx("complete"));
  assert.equal(result.headers.get("location"), sandboxOrigin + "/");
  assert.equal(result.cookies.get("__Host-byle_session")!.maxAge, 134);
  assert.equal(submit.mock.callCount(), 1);
});

test("the Live backchannel requires the service credential and never issues grants to peers", async (t) => {
  workspace("live");
  const submit = t.mock.method(globalThis, "fetch", async () => Response.json({ authenticated: true, secret }));
  const call = (headers: Record<string, string>, action = "check") =>
    POST(request(liveOrigin + "/sso/session", headers, { action, token: "2".repeat(64) }), ctx("session"));
  for (const headers of [{}, { ...auth, origin: liveOrigin }, { authorization: "Bearer " + "5".repeat(64) }])
    assert.equal((await call(headers)).status, 401);
  assert.equal((await call(auth, "issue")).status, 400);
  assert.equal(submit.mock.callCount(), 0);
  const result = await call(auth);
  assert.deepEqual(await result.json(), { authenticated: true });
  assert.equal(result.headers.get("cache-control"), "no-store");
});

test("a paired Sandbox rejects local password sign-in and local MFA changes", async (t) => {
  workspace("sandbox");
  const submit = t.mock.method(globalThis, "fetch", async () => Response.json({ authenticated: true }));
  const call = (path: string) => proxy(request(sandboxOrigin + "/api/" + path, {
    origin: sandboxOrigin, cookie: "__Host-byle_session=" + "6".repeat(64),
  }, { password: process.env.OWNER_PASSWORD }), { params: Promise.resolve({ path: path.split("/") }) });
  assert.equal((await call("session")).status, 403);
  assert.equal(submit.mock.callCount(), 0);
  assert.equal((await call("admin/mfa/disable")).status, 403);
  assert.equal(submit.mock.callCount(), 1);
});
