import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { GET, POST } from "../apps/web/app/sso/[action]/route";
import { POST as proxy } from "../apps/web/app/api/[...path]/route";
import { liveOrigin, sandboxOrigin } from "../apps/web/lib/sso";
import { dashboardPath, parseDashboardTarget } from "../apps/web/lib/workspace";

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

test("production disables delegated sign-in and blocks the old dashboard API", async () => {
  const original = process.env;
  try {
    process.env = { ...original, NODE_ENV: "production" };
    workspace("live");
    assert.equal((await GET(request(liveOrigin + "/sso/authorize"), ctx("authorize"))).status, 410);
    assert.equal((await POST(request(liveOrigin + "/sso/session", auth, {}), ctx("session"))).status, 410);
    assert.equal((await proxy(request(sandboxOrigin + "/api/session", { origin: sandboxOrigin }, {}),
      { params: Promise.resolve({ path: ["session"] }) })).status, 410);
  } finally { process.env = original; }
});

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

test("only a complete, unambiguous application scope can travel through a dashboard link", async () => {
  workspace("sandbox");
  const ref = "e".repeat(64);
  const scope = { home: "live" as const, ref };
  assert.equal(dashboardPath(false, true, scope), "/?view=keys&appRef=" + ref + "&home=live");
  assert.equal(dashboardPath(true, false, scope), "/?view=transactions&appRef=" + ref + "&home=live");
  assert.throws(() => dashboardPath(false, false, scope));
  assert.equal(parseDashboardTarget({ view: "keys", appRef: [ref, ref], home: "live" }), null);
  assert.equal(parseDashboardTarget({ view: "keys", appRef: ref, home: "sandbox" })?.scope?.ref, ref);
  const valid = "view=keys&appRef=" + ref + "&home=live";
  for (const query of [
    "view=keys&home=live", "view=keys&appRef=" + ref, "appRef=" + ref + "&home=sandbox",
    "view=keys&home=live&appRef=", "view=transactions&appRef=invalid&home=live",
    valid + "&appRef=" + ref, valid + "&home=live", valid + "&view=transactions",
    valid.replace("keys", "overview"), valid.replace("live", "https://example.org"),
    valid.replace(ref, ref.toUpperCase()), valid.replace(ref, ref + "0"),
  ]) {
    assert.equal(parseDashboardTarget(new URLSearchParams(query)), null);
    const response = await GET(request(sandboxOrigin + "/sso/start?" + query), ctx("start"));
    assert.equal(response.status, 400);
    assert.equal(response.headers.get("location"), null);
  }
});

test("an app link survives SSO and the Live login prompt while unrelated query parameters do not", async (t) => {
  const ref = "d".repeat(64), code = "c".repeat(64), parent = "1".repeat(64);
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === liveOrigin + "/sso/session") return Response.json({ token: "2".repeat(64), maxAge: 120 });
    assert.equal(new URL(url).pathname, "/admin/sessions/sandbox/issue");
    return Response.json({ code });
  });
  for (const view of ["keys", "transactions"]) {
    workspace("sandbox");
    const query = "view=" + view + "&appRef=" + ref + "&home=live";
    const filtered = "&app=other&return=https://example.org&search=private";
    const start = await GET(request(sandboxOrigin + "/sso/start?" + query + filtered), ctx("start"));
    const verifier = start.cookies.get("__Host-byle_flow")!.value;
    const challenge = createHash("sha256").update(verifier).digest("hex");
    const authorize = liveOrigin + "/sso/authorize?challenge=" + challenge + "&" + query;
    assert.equal(start.headers.get("location"), authorize);
    workspace("live");
    const login = await GET(request(authorize + filtered), ctx("authorize"));
    assert.equal(login.headers.get("location"), liveOrigin + "/login?challenge=" + challenge + "&" + query);
    const granted = await GET(request(authorize + filtered, { cookie: "__Host-byle_session=" + parent }), ctx("authorize"));
    const complete = sandboxOrigin + "/sso/complete?code=" + code + "&" + query;
    assert.equal(granted.headers.get("location"), complete);
    workspace("sandbox");
    const result = await GET(request(complete + filtered, { cookie: "__Host-byle_flow=" + verifier }), ctx("complete"));
    assert.equal(result.headers.get("location"), sandboxOrigin + "/?" + query);
  }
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
