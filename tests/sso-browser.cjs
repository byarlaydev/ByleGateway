// Local live dashboard smoke test. Build first, then run `node tests/sso-browser.cjs`
// with a loopback-only DATABASE_URL, Playwright, Chrome and OpenSSL installed.
// A disposable schema, temporary credentials and isolated processes are created here.
const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const { generateKeyPairSync, randomBytes, randomUUID } = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");
const http = require("node:http");
const https = require("node:https");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require("playwright");
const { TOTP, Secret } = require("otpauth");
const { Pool } = require("pg");

const live = "live-gateway.byle.me", retired = "gateway.byle.me";
const hosts = [live, retired];
const session = "__Host-byle_session";
const appName = "Example Shop";
const order = "live-fixture-order";
const secret = () => randomBytes(32).toString("hex");
const botToken = "12345678:" + secret().slice(0, 35);
let phase = "fixture setup", passwordPosts = 0;

async function freePort() {
  const server = http.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function start(children, cwd, args, env, path) {
  const child = spawn(process.execPath, args, { cwd: resolve(__dirname, "../apps/" + cwd), env, stdio: "ignore" });
  children.push(child);
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch("http://127.0.0.1:" + env.PORT + path, { redirect: "manual" });
      await res.body?.cancel();
      if (res.status < 500) return;
    } catch {}
    await delay(100);
  }
  throw new Error("Server did not start");
}

async function fixture(db, schema) {
  const { beginMfa, enableMfa } = require("../apps/api/dist/mfa");
  await db.query(schema);
  const { secret } = await beginMfa();
  const otp = new TOTP({ secret: Secret.fromBase32(secret) });
  await enableMfa(otp.generate({ timestamp: Date.now() - 30000 }));
  for (const [name, orderId, prefix] of [[appName, order, "bg_11111111"], ["Other Shop", "live-other", "bg_22222222"]]) {
    const id = randomUUID();
    await db.query("INSERT INTO apps (id,name,key_hash,key_prefix,webhook_url) VALUES ($1,$2,$3,$4,$5)",
      [id, name, randomUUID(), prefix, "https://live.example.com/byle"]);
    await db.query("INSERT INTO payments (id,app_id,order_id,amount,status) VALUES ($1,$2,$3,4000,'SUCCESS')",
      [randomUUID(), id, orderId]);
  }
  return otp;
}

// Intercept every redirect at the transport layer. Chrome sees two HTTPS origins
// and applies the actual host-only cookie, SameSite and Secure rules.
async function localProxy(port) {
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
    .export({ format: "pem", type: "pkcs8" });
  const cert = execFileSync("openssl", [
    "req", "-new", "-x509", "-days", "1", "-subj", "/CN=localhost", "-key", "/dev/stdin",
  ], { input: key });
  const server = https.createServer({ key, cert }, (req, res) => {
    const host = req.headers.host;
    if (!hosts.includes(host) || !req.url.startsWith("/")) return res.writeHead(400).end();
    if (req.method === "POST" && req.url === "/api/session") {
      if (host !== live) return res.writeHead(403).end();
      passwordPosts++;
    }
    const local = http.request({
      host: "127.0.0.1", port, method: req.method, path: req.url,
      headers: { ...req.headers, "x-forwarded-proto": "https", "x-forwarded-host": host },
    }, (reply) => {
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    local.on("error", () => res.destroy());
    req.pipe(local);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function verify(browser, passwordValue, otp) {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true, serviceWorkers: "block", viewport: { width: 1320, height: 900 },
  });
  const blocked = [];
  await context.route("**/*", (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const write = !["GET", "HEAD"].includes(req.method());
    if (url.protocol === "https:" && hosts.includes(url.host) &&
        (!write || ["/api/session", "/api/admin/telegram"].includes(url.pathname))) return route.continue();
    blocked.push(req.method());
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const password = page.locator('input[autocomplete="current-password"]');
  const sections = page.getByRole("navigation", { name: "App sections" });
  const back = page.getByRole("link", { name: "Back to apps", exact: true });
  const rows = page.locator(".app-row");
  const checkLayout = async () => {
    await page.evaluate(() => document.fonts.ready);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.equal(await page.getByText(/sandbox/i).count(), 0);
    assert.equal(await page.locator(".environment-switch").count(), 0);
  };
  const appList = async () => {
    phase = "live application list";
    await page.waitForURL("https://" + live + "/?view=keys");
    await button(appName).waitFor();
    await button("Other Shop").waitFor();
    assert.equal(await rows.count(), 2);
    await checkLayout();
  };
  let appRef;
  const appView = async (view) => {
    phase = "scoped app " + view;
    await page.waitForURL(url => url.host === live && url.searchParams.get("view") === view);
    await page.getByRole("heading", { name: appName, level: 1, exact: true }).waitFor();
    await sections.waitFor();
    const params = new URL(page.url()).searchParams;
    appRef ||= params.get("appRef");
    assert.match(appRef, /^[a-f0-9]{64}$/);
    assert.equal(params.get("appRef"), appRef);
    assert.equal(params.get("home"), "live");
    assert.equal(await button("Filter application").count(), 0);
    assert.equal(await page.getByText("Other Shop").count(), 0);
    if (view === "keys") {
      assert.equal(await rows.count(), 1);
      assert.ok((await rows.locator("code").first().innerText()).startsWith("bg_11111111"));
      assert.equal(await rows.locator('input[type="url"]').inputValue(), "https://live.example.com/byle");
    } else {
      await button("View " + order).waitFor();
      assert.equal(await page.locator("tbody tr").count(), 1);
    }
    await checkLayout();
  };
  phase = "retired entry to live login";
  await page.goto("https://" + retired + "/?view=keys");
  await password.waitFor();
  assert.equal(new URL(page.url()).origin, "https://" + live);
  await checkLayout();
  phase = "live password and MFA";
  await password.fill(passwordValue);
  await page.locator('button[type="submit"]').click();
  const mfa = page.locator('input[autocomplete="one-time-code"]');
  await mfa.fill(otp.generate());
  await page.locator('button[type="submit"]').click();
  await appList();
  assert.equal(passwordPosts, 2);
  const cookies = (await context.cookies()).filter((cookie) => cookie.name === session);
  assert.equal(cookies.length, 1);
  const [cookie] = cookies;
  assert.ok(cookie.domain === live && cookie.secure && cookie.httpOnly && cookie.sameSite === "Strict");
  await button(appName).click();
  await appView("transactions");
  phase = "search scoped transactions";
  const search = page.getByLabel("Search transactions", { exact: true });
  // The other app has this order. It must never match in Example Shop.
  await search.fill("live-other");
  await button("Clear filters").waitFor();
  assert.equal(await page.locator("tbody tr").count(), 0);
  await checkLayout();

  phase = "reset scoped transaction filters";
  await button("Clear filters").click();
  await appView("transactions");
  assert.equal(await search.inputValue(), "");

  phase = "open scoped transaction details";
  await button("View " + order).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText(order, { exact: true }).waitFor();
  await dialog.getByText(appName, { exact: true }).waitFor();
  await checkLayout();
  assert.ok(await dialog.locator(".modal").evaluate(panel => panel.scrollWidth <= panel.clientWidth),
    "Unexpected horizontal scrolling in transaction details");

  phase = "close scoped transaction details";
  await dialog.getByRole("button", { name: "Close dialog", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await appView("transactions");
  phase = "reload scoped transactions";
  await page.reload();
  await appView("transactions");
  await sections.getByRole("button", { name: "Keys & webhooks", exact: true }).click();
  await appView("keys");
  phase = "app actions and webhook confirmations";
  await require("./app-controls.cjs")(page, appName);
  await back.click();
  await appList();
  phase = "preserve overview filters in full transaction history";
  await page.goto("https://" + live + "/");
  await button("Filter application").click();
  await page.getByRole("option", { name: appName, exact: true }).click();
  await button("Date range").click();
  await page.getByRole("option", { name: "Last 7 days", exact: true }).click();
  await button("Filter status").click();
  await page.getByRole("option", { name: "Successful", exact: true }).click();
  await search.fill("fixture-order");
  await button("View all transactions").click();
  await page.getByRole("heading", { name: "Transactions", exact: true }).waitFor();
  await button("View " + order).waitFor();
  assert.equal(await search.inputValue(), "fixture-order");
  assert.equal(await button("Filter application").innerText(), appName);
  assert.equal(await button("Date range").innerText(), "Last 7 days");
  assert.equal(await button("Filter status").innerText(), "Successful");
  await checkLayout();

  const panel = page.getByRole("region", { name: "Telegram notifications" });
  const token = panel.getByLabel("Bot token");
  const chat = panel.getByLabel("Chat ID");
  const expired = panel.getByRole("checkbox", { name: "Expired" });
  const enabled = panel.getByRole("switch", { name: "Enable notifications" });
  const save = button("Save notifications");
  const settings = async () => {
    await page.locator(".topbar").getByText("Live", { exact: true }).waitFor();
    if (await button("Open navigation").isVisible()) await button("Open navigation").click();
    await button("Settings").click();
    await token.waitFor();
    await checkLayout();
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
  };
  phase = "desktop Telegram notification settings";
  await settings();
  assert.ok(await save.isDisabled());
  assert.equal(await token.getAttribute("type"), "password");
  await token.fill(botToken);
  await chat.fill("-1001234567890");
  await expired.uncheck();
  await save.click();
  await panel.getByText("Telegram notifications saved.", { exact: true }).waitFor();
  assert.ok(!(await token.inputValue()));
  assert.ok(await save.isDisabled());
  assert.ok(await button("Send test message").isEnabled());

  phase = "mobile settings reload";
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await settings();
  assert.equal(await chat.inputValue(), "-1001234567890");
  assert.ok(!(await token.inputValue()));
  assert.ok(!await expired.isChecked());
  assert.ok(await enabled.isChecked());
  const snapshot = await page.evaluate(async () => (await fetch("/api/admin/telegram")).json());
  assert.ok(snapshot.configured && snapshot.enabled && !JSON.stringify(snapshot).includes(botToken));

  phase = "pause notifications";
  await enabled.click();
  await save.click();
  await panel.getByText("Telegram notifications paused.", { exact: true }).waitFor();
  await page.setViewportSize({ width: 320, height: 740 });
  await page.reload();
  await settings();
  assert.ok(!await enabled.isChecked());
  assert.ok(!(await token.inputValue()));

  phase = "disconnect confirmation and persistence";
  await button("Disconnect").click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await chat.inputValue(), "-1001234567890");
  await button("Disconnect").click();
  await dialog.getByRole("button", { name: "Disconnect Telegram" }).click();
  await panel.getByText("Telegram disconnected.", { exact: true }).waitFor();
  await page.reload();
  await settings();
  assert.equal(await chat.inputValue(), "");
  assert.ok(await save.isDisabled());
  assert.equal(await button("Send test message").count(), 0);

  phase = "sign-out and rejected session replay";
  if (await button("Open navigation").isVisible()) await button("Open navigation").click();
  await button("Sign out").click();
  await password.waitFor();
  assert.equal(new URL(page.url()).host, live);
  await context.addCookies(cookies);
  const res = await page.goto("https://" + live + "/api/session");
  assert.equal(res.status(), 200);
  assert.equal((await res.json()).authenticated, false);
  assert.equal(blocked.length, 0);
  console.log("PASS live redirect, owner MFA, scoped transactions, app controls, filters, Telegram save/reload/pause/disconnect, 1320/390/320px layout and logout");
}

async function main() {
  const url = new URL(process.env.DATABASE_URL);
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
  assert.ok([...url.searchParams].every(([k, v]) => k === "host" && v.startsWith("/")));
  const admin = new Pool({ connectionString: url.href });
  const schemaName = "browser_" + randomBytes(8).toString("hex");
  url.searchParams.set("options", "-c search_path=" + schemaName);
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
    NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
    OWNER_TOKEN: secret(), OWNER_PASSWORD: secret(), BYLE_SSO_SECRET: secret(), BYLE_SSO_WORKSPACE: "live",
    MFA_ENCRYPTION_KEY: secret(), WEBHOOK_ENCRYPTION_KEY: secret(),
    DATABASE_URL: url.href, WORKER_ENABLED: "false", API_BIND_ADDRESS: "127.0.0.1",
    MMPAY_APP_ID: "fixture", MMPAY_SECRET_KEY: "sk_live_fixture", MMPAY_PUBLISHABLE_KEY: "pk_live_fixture",
    MMPAY_API_BASE_URL: "http://127.0.0.1:9", PUBLIC_API_URL: "https://api.example.com",
    CHECKOUT_ORIGIN: "https://live-gateway.byle.me",
  };
  Object.assign(process.env, env);
  const { db, schema } = require("../apps/api/dist/db");
  const children = [];
  let browser, server, created = false;
  try {
    await admin.query("CREATE SCHEMA " + schemaName);
    created = true;
    assert.equal((await db.query("SELECT current_schema() AS s")).rows[0].s, schemaName);
    const otp = await fixture(db, schema);
    phase = "local API";
    const apiPort = await freePort();
    await start(children, "api", ["dist/main.js"], { ...env, PORT: String(apiPort) }, "/health");
    phase = "local web";
    const port = await freePort();
    await start(children, "web", [require.resolve("next/dist/bin/next"), "start", "--hostname", "127.0.0.1"],
      { ...env, PORT: String(port), API_ORIGIN: "http://127.0.0.1:" + apiPort }, "/login");
    phase = "local Chrome launch";
    server = await localProxy(port);
    const mapping = hosts.map((host) => "MAP " + host + " 127.0.0.1:" + server.address().port);
    browser = await chromium.launch({
      channel: "chrome",
      args: ["--no-proxy-server", "--disable-quic", "--host-resolver-rules=" + [...mapping, "MAP * ~NOTFOUND"].join(", ")],
    });
    await verify(browser, env.OWNER_PASSWORD, otp);
  } finally {
    await browser?.close();
    server?.close();
    server?.closeAllConnections();
    await Promise.all(children.map(async (child) => {
      if (child.exitCode === null && child.signalCode === null) {
        const exit = once(child, "exit");
        child.kill();
        await exit;
      }
    }));
    await db.end();
    if (created) await admin.query("DROP SCHEMA " + schemaName + " CASCADE");
    await admin.end();
  }
}

main().catch((err) => {
  // Never print form fields, request URLs or session values.
  console.error("Browser smoke test failed during " + phase, err.name, err.stack?.match(/sso-browser\.cjs:\d+/)?.[0]);
  process.exitCode = 1;
});
