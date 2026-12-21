import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { GET, POST } from "../apps/web/app/api/[...path]/route";
import { withAppRefs } from "../apps/web/lib/app-scope";
import { liveOrigin, sandboxOrigin } from "../apps/web/lib/sso";

const live = { id: "1383cf08-b70f-4b46-881c-fb8836ffeb12", name: "Store" };
const sandbox = { id: "40af1b09-3374-422c-8473-03bb41ca1623", name: " Store " };
const other = { id: "4f858de1-9861-4ce6-ad94-c5ca65d78937", name: "Other" };
const overview = "/admin/overview", csv = "/admin/payments/export";
const secret = "b".repeat(64);

function fixture(t: TestContext, mode = "sandbox") {
  process.env.BYLE_SSO_WORKSPACE = mode;
  process.env.BYLE_SSO_SECRET = mode ? secret : "";
  process.env.OWNER_TOKEN = "1".repeat(64);
  process.env.OWNER_PASSWORD = "owner-fixture-password";
  const origin = mode === "sandbox" ? sandboxOrigin : liveOrigin;
  const data = {
    directory: { mode, apps: [sandbox, other] },
    report: { mode, apps: [sandbox, other], payments: [{ app_id: sandbox.id }] },
    authorized: true,
  };
  const requests: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, options: RequestInit) => {
    const url = new URL(input);
    if (["/admin/sessions/current", "/sso/session"].includes(url.pathname))
      return Response.json({ authenticated: data.authorized }, { status: data.authorized ? 200 : 401 });
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer " + process.env.OWNER_TOKEN);
    requests.push(url);
    switch (url.pathname) {
      case "/admin/app-directory": return Response.json(data.directory);
      case overview: return Response.json(data.report);
      case csv: return new Response("ID,Amount\n1,500", { headers: {
        "Content-Type": "text/csv", "Content-Disposition": "attachment; filename=report.csv",
      } });
      default: throw Error("Unexpected API request");
    }
  });
  function request(path: string, query = "", host = new URL(origin).host, method = "GET") {
    const cookie = (mode ? "__Host-byle_session=" : "byle_session=") + "2".repeat(64);
    const req = new NextRequest(origin + "/api" + path + "?" + query, { headers: { host, cookie, origin }, method });
    return (method === "GET" ? GET : POST)(req, { params: Promise.resolve({ path: path.slice(1).split("/") }) });
  }
  return { data, requests, request };
}

test("paired overviews add opaque keyed app references only for unique names", async (t) => {
  const { request, data } = fixture(t, "live");
  data.report.apps = [live, other, { ...sandbox, name: "sTore" }];
  const response = await request(overview);
  const { apps } = await response.json();
  assert.equal(apps[0].appRef, null);
  assert.equal(apps[2].appRef, null);
  assert.match(apps[1].appRef, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(apps).includes(secret));
  process.env.BYLE_SSO_SECRET = "a".repeat(64);
  assert.notEqual(withAppRefs([other])[0].appRef, apps[1].appRef);
});

test("an app view and CSV resolve the target's own ID and cannot broaden the app filter", async (t) => {
  const { request, requests } = fixture(t);
  const ref = withAppRefs([live])[0].appRef!;
  const query = "appRef=" + ref + "&app=all&app=" + other.id + "&days=365&search=foo&home=live";
  const response = await request(overview, query);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const report = await response.json();
  assert.deepEqual(report.apps, [{ ...sandbox, appRef: ref }]);
  assert.deepEqual(report.payments, [{ app_id: sandbox.id }]);
  assert.ok(!JSON.stringify(report).includes(other.id));
  const exportResponse = await request(csv, query);
  assert.equal(exportResponse.headers.get("content-type"), "text/csv");
  assert.equal(exportResponse.headers.get("content-disposition"), "attachment; filename=report.csv");
  assert.equal(await exportResponse.text(), "ID,Amount\n1,500");
  assert.deepEqual(requests.map(r => r.pathname), ["/admin/app-directory", overview, "/admin/app-directory", csv]);
  for (const req of [requests[1], requests[3]])
    assert.equal(req.search, "?app=" + sandbox.id + "&days=365&search=foo");
});

test("missing and ambiguous targets block report and CSV before any transaction query", async (t) => {
  const { request, requests, data } = fixture(t);
  const query = "appRef=" + withAppRefs([live])[0].appRef;
  for (const path of [overview, csv]) {
    data.directory.apps = [other];
    const missing = await request(path, query);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).scopeError, "missing");
    data.directory.apps = [sandbox, live];
    const duplicate = await request(path, query);
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).scopeError, "ambiguous");
  }
  assert.equal(requests.length, 4);
  assert.ok(requests.every(req => req.pathname === "/admin/app-directory"));
});

test("a stale directory, replaced app or unexpected transaction fails closed", async (t) => {
  const { request, data } = fixture(t);
  const query = "appRef=" + withAppRefs([live])[0].appRef;
  for (const [apps, status] of [[[live], 403], [[live, sandbox], 409], [[other], 404]] as const) {
    data.report.apps = [...apps];
    assert.equal((await request(overview, query)).status, status);
  }
  data.report.apps = [sandbox];
  data.report.payments.push({ app_id: other.id });
  const invalid = await request(overview, query);
  assert.equal(invalid.status, 403);
  assert.ok(!JSON.stringify(await invalid.json()).includes(other.id));
  data.directory.mode = "live";
  assert.equal((await request(csv, query)).status, 403);
});

test("the app directory stays private and a reference never grants access or writes", async (t) => {
  const { request, requests, data } = fixture(t);
  const query = "appRef=" + withAppRefs([live])[0].appRef;
  assert.equal((await request("/admin/app-directory")).status, 404);
  assert.equal((await request(overview, query, "example.com")).status, 403);
  assert.equal((await request(overview, "appRef=")).status, 400);
  assert.equal((await request(overview, query + "&" + query)).status, 400);
  assert.equal((await request("/admin/apps", query, undefined, "POST")).status, 400);
  data.authorized = false;
  assert.equal((await request(overview, query)).status, 401);
  assert.equal(requests.length, 0);
});

test("standalone reports keep their original shape and reject scoped links", async (t) => {
  const { request, data } = fixture(t, "");
  assert.deepEqual(await (await request(overview)).json(), data.report);
  assert.equal((await request(overview, "appRef=" + "f".repeat(64))).status, 403);
});
