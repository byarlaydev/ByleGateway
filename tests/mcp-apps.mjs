// Run with the local web/API pair and a disposable migrated database, as in tests/session.cjs.
// Uses test credentials only. No payment is created and no provider is contacted.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Client as PgClient } from "pg";
import { config } from "dotenv";

config({ path: new URL("../.env", import.meta.url), quiet: true });
const web = "http://127.0.0.1:3000";
const api = "http://127.0.0.1:4000";
const endpoint = new URL(web + "/mcp/apps");
const tool = "byle_create_application";
const run = randomUUID();
const request = { name: "MCP " + run, environment: "sandbox", idempotencyKey: run };
assert.ok(process.env.DATABASE_URL && process.env.OWNER_PASSWORD, "Local test settings required");
const db = new PgClient({ connectionString: process.env.DATABASE_URL });
assert.ok(["localhost", "127.0.0.1", "::1"].includes(db.host) || db.host.startsWith("/"));
const client = new Client({ name: "byle-apps-test", version: "1.0.0" });
const bearer = (token) => ({ Authorization: "Bearer " + token });
const hash = (text) => createHash("sha256").update(text).digest("hex");
let cookie, token, tokenId;

function dashboard(path, method = "GET", body, headers = { Cookie: cookie }) {
  return fetch(web + "/api/" + path, {
    method,
    redirect: "error",
    headers: { Origin: web, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function discovery(headers = {}, suffix = "") {
  return fetch(endpoint.href + suffix, {
    method: "POST",
    redirect: "error",
    headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

// Assert on booleans so a failing test never prints response bodies with credentials.
function checkRedaction(value) {
  const text = JSON.stringify(value);
  assert.ok(!/(bg_|byle_mcp_)[a-f0-9]{64}/i.test(text), "Secret in response");
  assert.ok(!text.includes(cookie) && !text.includes(hash(token)), "Session or token hash in response");
}

async function ownerData(path, method, body) {
  const res = await dashboard(path, method, body);
  assert.ok(res.ok, path + " returned " + res.status);
  assert.match(res.headers.get("cache-control") || "", /no-store/);
  return res.json();
}

async function issueToken() {
  const result = await ownerData("admin/mcp-tokens", "POST", {});
  assert.ok(/^byle_mcp_[a-f0-9]{64}$/.test(result.token));
  assert.ok(Date.parse(result.expires_at) > Date.now());
  const list = await ownerData("admin/mcp-tokens");
  assert.ok(!JSON.stringify(list).includes(result.token));
  const issued = list.tokens.find((t) => t.prefix === result.token.slice(0, 17));
  assert.ok(issued && !issued.token && !issued.token_hash);
  return { id: issued.id, secret: result.token };
}

async function create(args, expectError = false) {
  const result = await client.callTool({ name: tool, arguments: args });
  checkRedaction(result);
  assert.equal(Boolean(result.isError), expectError, "Unexpected tool outcome for " + args.name);
  if (expectError) return;
  const app = result.structuredContent;
  assert.ok(app?.id && app.name === args.name && app.environment === "sandbox");
  assert.ok(/^bg_[a-f0-9]{8}$/.test(app.keyPrefix) && !("key" in app));
  assert.equal(app.dashboardUrl, web + "/?view=keys");
  return app;
}

async function lookup(id) {
  const report = await ownerData("admin/overview");
  checkRedaction(report);
  const app = report.apps.find((item) => item.id === id);
  if (app) assert.ok(!("key_hash" in app) && !("mcp_sealed_key" in app));
  return app;
}

// A random nonexistent payment distinguishes a valid app key (404) from a rejected one (401).
async function keyStatus(key) {
  return (await fetch(api + "/v1/payments/" + randomUUID(), {
    headers: bearer(key),
    redirect: "error",
  })).status;
}

await db.connect();
try {
  const login = await dashboard("session", "POST", { password: process.env.OWNER_PASSWORD }, {});
  assert.equal(login.status, 200);
  cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);
  assert.equal((await ownerData("admin/setup")).mode, "sandbox");

  assert.equal((await dashboard("admin/mcp-tokens", "GET", undefined, {})).status, 401);
  assert.equal((await dashboard("admin/mcp-tokens", "POST", {}, {})).status, 401);
  const foreign = { Cookie: cookie, Origin: "https://other.invalid" };
  assert.equal((await dashboard("admin/mcp-tokens", "POST", {}, foreign)).status, 403);
  ({ secret: token, id: tokenId } = await issueToken());
  const stored = await db.query("SELECT * FROM mcp_tokens WHERE id=$1", [tokenId]);
  assert.ok(stored.rows[0]?.token_hash === hash(token));
  assert.ok(!JSON.stringify(stored.rows).includes(token));

  assert.equal((await discovery()).status, 401);
  assert.equal((await discovery({ Cookie: cookie })).status, 401);
  assert.equal((await discovery(bearer("byle_mcp_" + "f".repeat(64)))).status, 401);
  assert.equal((await discovery({ ...bearer(token), Origin: foreign.Origin })).status, 403);
  assert.equal((await discovery(bearer(token), "?token=dummy")).status, 400);
  assert.equal(await keyStatus(token), 401);
  assert.equal((await dashboard("admin/overview", "GET", undefined, bearer(token))).status, 401);
  assert.equal((await dashboard("admin/mcp/applications", "POST", request)).status, 404);
  const internal = await fetch(api + "/admin/mcp/applications", {
    method: "POST",
    redirect: "error",
    headers: { ...bearer(token), "Content-Type": "application/json", "X-Byle-MCP-Token": token },
    body: JSON.stringify(request),
  });
  assert.equal(internal.status, 401);

  await client.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: bearer(token), redirect: "error" },
    fetch: (input, init) => {
      const req = new Request(input, init);
      assert.ok(req.url === endpoint.href);
      return fetch(req, { redirect: "error" });
    },
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), [tool]);
  assert.ok(tools[0].outputSchema);
  assert.equal(tools[0].annotations.readOnlyHint, false);
  assert.equal(tools[0].annotations.idempotentHint, true);

  for (const patch of [
    { environment: "live" }, { name: "  " }, { name: "x".repeat(61) },
    { idempotencyKey: "short" }, { idempotencyKey: "invalid key" }, { key: "dummy" },
  ]) await create({ ...request, ...patch }, true);
  const [first, second] = await Promise.all([create(request), create(request)]);
  const used = (await ownerData("admin/mcp-tokens")).tokens.find((entry) => entry.id === tokenId);
  assert.ok(used?.last_used_at);
  assert.equal(first.id, second.id);
  assert.equal((await create(request)).id, first.id);
  await create({ ...request, name: request.name + " changed" }, true);
  await create({ ...request, idempotencyKey: randomUUID(), name: request.name.toLowerCase() }, true);

  const rows = await db.query("SELECT * FROM apps WHERE mcp_token_id=$1", [tokenId]);
  assert.equal(rows.rowCount, 1);
  const row = rows.rows[0];
  assert.equal(row.id, first.id);
  assert.ok(row.mcp_sealed_key && row.mcp_request_hash === hash(request.idempotencyKey));
  checkRedaction(row);
  assert.equal((await lookup(first.id)).key_claimable, true);
  const path = "admin/apps/" + first.id + "/claim-key";
  assert.equal((await dashboard(path, "POST", {}, bearer(token))).status, 401);
  assert.equal((await dashboard(path, "POST", {}, foreign)).status, 403);
  const attempts = await Promise.all([dashboard(path, "POST", {}), dashboard(path, "POST", {})]);
  const success = attempts.filter((res) => res.ok);
  assert.equal(success.length, 1);
  assert.ok(attempts.some((res) => res.status === 409));
  assert.match(success[0].headers.get("cache-control") || "", /no-store/);
  const { key } = await success[0].json();
  assert.ok(/^bg_[a-f0-9]{64}$/.test(key) && key.startsWith(first.keyPrefix));
  assert.ok(row.key_hash === hash(key) && !row.mcp_sealed_key.includes(key));
  assert.equal(await keyStatus(key), 404);
  assert.equal((await discovery(bearer(key))).status, 401);
  assert.equal((await create(request)).id, first.id);
  assert.equal((await lookup(first.id)).key_claimable, false);
  assert.equal((await dashboard(path, "POST", {})).status, 409);

  for (const action of ["revoke", "delete", "rotate", "expire"]) {
    const app = await create({ ...request, name: request.name + " " + action, idempotencyKey: randomUUID() });
    const base = "admin/apps/" + app.id;
    if (action === "revoke") await ownerData(base + "/key", "DELETE");
    if (action === "delete") await ownerData(base, "DELETE", { name: app.name });
    if (action === "rotate") await ownerData(base + "/rotate-key", "POST", {});
    if (action === "expire") await db.query(
      "UPDATE apps SET created_at=now()-interval '2 hours' WHERE id=$1 AND mcp_token_id=$2",
      [app.id, tokenId],
    );
    assert.ok(!(await lookup(app.id))?.key_claimable);
    assert.ok([404, 409].includes((await dashboard(base + "/claim-key", "POST", {})).status));
  }

  const retained = await db.query(
    "SELECT id FROM apps WHERE mcp_token_id=$1 AND mcp_sealed_key IS NOT NULL AND created_at>now()-interval '1 hour'",
    [tokenId],
  );
  assert.equal(retained.rowCount, 0, "Discard sealed copies after claim, rotation, deletion or revocation");
  // The quota counts new apps, including deleted apps. Replays still work at the limit.
  for (let i = 5; i < 20; i++)
    await create({ ...request, name: request.name + " " + i, idempotencyKey: randomUUID() });
  await create({ ...request, name: request.name + " extra", idempotencyKey: randomUUID() }, true);
  assert.equal((await create(request)).id, first.id);
  const count = await db.query("SELECT 1 FROM apps WHERE mcp_token_id=$1", [tokenId]);
  assert.equal(count.rowCount, 20);
  const expired = await issueToken();
  await db.query("UPDATE mcp_tokens SET expires_at=now()-interval '1 minute' WHERE id=$1", [expired.id]);
  assert.equal((await discovery(bearer(expired.secret))).status, 401);
  const revokePath = "admin/mcp-tokens/" + tokenId;
  assert.equal((await dashboard(revokePath, "DELETE", undefined, bearer(token))).status, 401);
  assert.equal((await dashboard(revokePath, "DELETE", undefined, foreign)).status, 403);
  assert.equal((await ownerData(revokePath, "DELETE")).revoked, true);
  assert.equal((await discovery(bearer(token))).status, 401);
  await assert.rejects(client.callTool({ name: tool, arguments: request }));
  assert.equal(await keyStatus(key), 404);
  const current = await ownerData("admin/mcp-tokens");
  assert.ok(!current.tokens.some((item) => [expired.id, tokenId].includes(item.id)));
  const { entries } = await ownerData("admin/audit");
  checkRedaction(entries);
  for (const action of ["app.created", "app.key_claimed"]) {
    assert.equal(entries.filter((e) => e.action === action && e.detail.appId === first.id).length, 1);
  }
  assert.ok(entries.some((e) => e.action === "mcp.token_revoked" && e.detail.tokenId === tokenId));
  tokenId = undefined;
} finally {
  await client.close();
  await db.end();
  if (cookie) {
    if (tokenId) await dashboard("admin/mcp-tokens/" + tokenId, "DELETE");
    const apps = await ownerData("admin/overview");
    for (const app of apps.apps.filter((item) => item.name.includes(run))) {
      await ownerData("admin/apps/" + app.id, "DELETE", { name: app.name });
    }
    await dashboard("session", "DELETE");
  }
}
console.log("Private MCP passed scoped access, app creation, retries, one-time key collection, expiry and revocation.");
