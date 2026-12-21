// Local-only check with two disposable SSO web servers (Sandbox :3000, Live :3001).
// Run with Node, OpenSSL, Chrome, @playwright/test and the synthetic fixture's
// OWNER_PASSWORD and SSO_TEST_MFA_SECRET (base32). The Sandbox process also
// needs a test-only backchannel to the local Live web server. Never use real credentials.
// Repeat with SSO_START_LIVE=1 and a fresh TOTP window to start and sign out on Live.
// Seed Example Shop in both DBs, plus Live Only and Sandbox Only in their own DBs.
// Use <mode>-fixture-order in Example Shop and <mode>-other in the other app.
// Set SSO_WIDTH=390 or 320 for mobile. SSO_CAPTURE=1 saves synthetic fixture screenshots.
const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const { generateKeyPairSync } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const http = require("node:http");
const https = require("node:https");
const { once } = require("node:events");
const { chromium } = require("@playwright/test");
const { TOTP, Secret } = require("otpauth");

const live = "live-gateway.byle.me", sandbox = "gateway.byle.me";
const ports = new Map([[live, 3001], [sandbox, 3000]]);
const session = "__Host-byle_session";
const fromLive = process.env.SSO_START_LIVE === "1";
const width = Number(process.env.SSO_WIDTH || 1320);
const home = fromLive ? live : sandbox;
const peer = fromLive ? sandbox : live;
const mode = host => host === live ? "live" : "sandbox";
const label = host => host === live ? "Live" : "Sandbox";
let phase = "fixture setup", passwordPosts = 0;

// Intercept every redirect at the transport layer. Chrome sees two HTTPS origins
// and applies the actual host-only cookie, SameSite and Secure rules.
async function localProxy() {
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
    .export({ format: "pem", type: "pkcs8" });
  const cert = execFileSync("openssl", [
    "req", "-new", "-x509", "-days", "1", "-subj", "/CN=localhost", "-key", "/dev/stdin",
  ], { input: key });
  const server = https.createServer({ key, cert }, (req, res) => {
    const host = req.headers.host;
    if (!ports.has(host) || !req.url.startsWith("/")) return res.writeHead(400).end();
    if (req.method === "POST" && req.url === "/api/session") {
      if (host !== live) return res.writeHead(403).end();
      passwordPosts++;
    }
    const local = http.request({
      host: "127.0.0.1", port: ports.get(host), method: req.method, path: req.url,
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

async function verify(browser) {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true, serviceWorkers: "block", viewport: { width, height: 900 },
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.protocol === "https:" && ports.has(url.host) ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const password = page.locator('input[autocomplete="current-password"]');
  const appName = "Example Shop";
  const listUrl = "https://" + home + "/?view=keys";
  const picker = (name = appName) =>
    page.getByRole("navigation", { name: "Environment for " + name, exact: true });
  const sections = page.getByRole("navigation", { name: "App sections" });
  const back = page.getByRole("link", { name: "Back to apps", exact: true });
  const rows = page.locator(".app-row");
  const checkLayout = async (picture) => {
    await page.evaluate(() => document.fonts.ready);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      "Unexpected horizontal scrolling");
    if (picture && process.env.SSO_CAPTURE === "1")
      await page.screenshot({ fullPage: true, path: resolve(__dirname, "../../" + picture + "-" + width + ".png") });
  };
  const appList = async () => {
    phase = label(home) + " application list";
    await page.waitForURL(listUrl);
    await picker().waitFor();
    await picker(label(home) + " Only").waitFor();
    assert.equal(await page.locator(".topbar .environment-switch").count(), 0);
    assert.equal(await rows.filter({ has: picker() }).count(), 1);
    const state = await page.evaluate(async () => (await fetch("/api/session")).json());
    assert.equal(state.authenticated, true);
  };
  const switchTo = (host, name) => picker(name).getByRole("link", { name: label(host), exact: true }).click();
  let appRef;
  const appView = async (host, view) => {
    phase = label(host) + " app " + view;
    await page.waitForURL(url => url.host === host && url.searchParams.get("view") === view);
    await page.getByRole("heading", { name: appName, level: 1, exact: true }).waitFor();
    await picker().waitFor();
    await sections.waitFor();
    const params = new URL(page.url()).searchParams;
    appRef ||= params.get("appRef");
    assert.match(appRef, /^[a-f0-9]{64}$/);
    assert.equal(params.get("appRef"), appRef);
    assert.equal(params.get("home"), mode(home));
    assert.deepEqual([...params.keys()].sort(), ["appRef", "home", "view"]);
    assert.equal(await button("Filter application").count(), 0);
    assert.equal(await page.getByText(/Live Only|Sandbox Only/).count(), 0);
    if (view === "keys") {
      assert.equal(await rows.count(), 1);
      const prefix = host === live ? "bg_11111111" : "bg_22222222";
      assert.ok((await rows.locator("code").first().innerText()).startsWith(prefix));
      const url = rows.locator('input[type="url"]');
      await url.waitFor();
      assert.equal(await url.inputValue(), "https://" + mode(host) + ".example.com/byle");
    } else {
      await button("View " + mode(host) + "-fixture-order").waitFor();
      assert.equal(await page.locator("tbody tr").count(), 1);
    }
    await checkLayout();
  };
  phase = fromLive ? "Live entry" : "Sandbox entry and Live redirect";
  await page.goto(listUrl);
  await password.waitFor();
  assert.equal(new URL(page.url()).origin, "https://" + live);
  assert.equal(await page.locator(".environment-switch").count(), 0);
  phase = "Live password";
  await password.fill(process.env.OWNER_PASSWORD);
  await page.locator('button[type="submit"]').click();
  phase = "Live MFA";
  const mfa = page.locator('input[autocomplete="one-time-code"]');
  await mfa.waitFor();
  const otp = new TOTP({ secret: Secret.fromBase32(process.env.SSO_TEST_MFA_SECRET) });
  await mfa.fill(otp.generate());
  await page.locator('button[type="submit"]').click();
  await appList();
  await checkLayout("app-key");
  await switchTo(home);
  await appView(home, "keys");
  await back.click();
  await appList();
  await switchTo(peer);
  await appView(peer, "keys");
  await checkLayout("app-detail");
  phase = "App actions and webhook confirmations";
  await require("./app-controls.cjs")(page, appName);

  phase = "separate host-only cookies";
  const all = await context.cookies();
  assert.ok(!all.some((cookie) => cookie.name === "__Host-byle_flow"));
  const cookies = all.filter((cookie) => cookie.name === session);
  assert.equal(cookies.length, 2);
  assert.ok(cookies[0].value !== cookies[1].value);
  for (const host of ports.keys()) {
    const cookie = cookies.find((entry) => entry.domain === host);
    assert.ok(cookie && cookie.secure && cookie.httpOnly && cookie.sameSite === "Strict");
  }

  await sections.getByRole("button", { name: "Transactions", exact: true }).click();
  await appView(peer, "transactions");
  await checkLayout("app-transactions");

  phase = "search scoped transactions";
  const search = page.getByLabel("Search transactions", { exact: true });
  // The other app has this order. It must never match in Example Shop.
  await search.fill(mode(peer) + "-other");
  await button("Clear filters").waitFor();
  assert.equal(await page.locator("tbody tr").count(), 0);
  await checkLayout();

  phase = "reset scoped transaction filters";
  await button("Clear filters").click();
  await appView(peer, "transactions");
  assert.equal(await search.inputValue(), "");

  phase = "open scoped transaction details";
  const order = mode(peer) + "-fixture-order";
  await button("View " + order).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText(order, { exact: true }).waitFor();
  await dialog.getByText(appName, { exact: true }).waitFor();
  await checkLayout("app-transaction-detail");
  assert.ok(await dialog.locator(".modal").evaluate(panel => panel.scrollWidth <= panel.clientWidth),
    "Unexpected horizontal scrolling in transaction details");

  phase = "close scoped transaction details";
  await dialog.getByRole("button", { name: "Close dialog", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  await appView(peer, "transactions");
  await switchTo(home);
  await appView(home, "transactions");
  phase = "reload scoped transactions";
  await page.reload();
  await appView(home, "transactions");
  await sections.getByRole("button", { name: "Keys & webhooks", exact: true }).click();
  await appView(home, "keys");
  await switchTo(peer);
  await appView(peer, "keys");
  await back.click();
  await appList();

  phase = "missing peer app";
  const [missing] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.host === peer && url.pathname === "/api/admin/overview" && url.searchParams.has("appRef");
    }),
    switchTo(peer, label(home) + " Only"),
  ]);
  assert.equal(missing.status(), 404);
  assert.equal((await missing.json()).scopeError, "missing");
  await back.waitFor();
  assert.equal(await page.locator(".app-row, tbody tr").count(), 0);
  await back.click();
  await appList();
  assert.equal(passwordPosts, 2); // One password check and one second factor.
  phase = "preserve overview filters in full transaction history";
  await page.goto("https://" + home + "/");
  await button("Filter application").click();
  await page.getByRole("option", { name: appName, exact: true }).click();
  await button("Date range").click();
  await page.getByRole("option", { name: "Last 7 days", exact: true }).click();
  await button("Filter status").click();
  await page.getByRole("option", { name: "Successful", exact: true }).click();
  await search.fill("fixture-order");
  await button("View all transactions").click();
  await page.getByRole("heading", { name: "Transactions", exact: true }).waitFor();
  await button("View " + mode(home) + "-fixture-order").waitFor();
  assert.equal(await search.inputValue(), "fixture-order");
  assert.equal(await button("Filter application").innerText(), appName);
  assert.equal(await button("Date range").innerText(), "Last 7 days");
  assert.equal(await button("Filter status").innerText(), "Successful");
  await checkLayout();

  phase = "global sign-out";
  if (await button("Open navigation").isVisible()) await button("Open navigation").click();
  await button("Sign out").click();
  await password.waitFor();
  assert.equal(new URL(page.url()).host, live);
  phase = "replay revoked cookies";
  await context.addCookies(cookies);
  for (const host of ports.keys()) {
    const res = await page.goto("https://" + host + "/api/session");
    assert.equal(res.status(), 200);
    assert.equal((await res.json()).authenticated, false);
  }
  console.log("PASS", label(home), width, "one login and MFA, app keys, safe webhook and app confirmations, retained filters, scoped transaction search, reset and details, reload, missing peer, host-only cookies, shared logout and replay rejection");
}

async function main() {
  assert.ok(process.env.OWNER_PASSWORD && process.env.SSO_TEST_MFA_SECRET);
  const server = await localProxy();
  let browser;
  try {
    phase = "local Chrome launch";
    const mapping = [...ports.keys()].map((host) => "MAP " + host + " 127.0.0.1:" + server.address().port);
    browser = await chromium.launch({
      channel: "chrome",
      args: ["--no-proxy-server", "--disable-quic", "--host-resolver-rules=" + [...mapping, "MAP * ~NOTFOUND"].join(", ")],
    });
    await verify(browser);
  } finally {
    await browser?.close();
    server.close();
    server.closeAllConnections();
  }
}

main().catch(() => {
  // Errors from the browser may contain private URLs or form values.
  console.error("SSO browser test failed during " + phase);
  process.exitCode = 1;
});
