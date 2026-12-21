// Local-only check with two disposable SSO web servers (Sandbox :3000, Live :3001).
// Run with Node, OpenSSL, Chrome, @playwright/test and the synthetic fixture's
// OWNER_PASSWORD and SSO_TEST_MFA_SECRET (base32). The Sandbox process also
// needs a test-only backchannel to the local Live web server. Never use real credentials.
// Repeat with SSO_START_LIVE=1 and a fresh TOTP window to start and sign out on Live.
const assert = require("node:assert/strict");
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
    ignoreHTTPSErrors: true, serviceWorkers: "block", viewport: { width: 1320, height: 900 },
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.protocol === "https:" && ports.has(url.host) ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const password = page.locator('input[autocomplete="current-password"]');
  const environment = page.getByRole("navigation", { name: "Gateway environment" });
  const dashboard = async (host, title, view) => {
    phase = (host === live ? "Live " : "Sandbox ") + title;
    await page.waitForURL("https://" + host + "/?view=" + view);
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
    await environment.waitFor();
    const state = await page.evaluate(async () => (await fetch("/api/session")).json());
    assert.equal(state.authenticated, true);
  };
  const switchTo = (name) => environment.getByRole("link", { name, exact: true }).click();
  phase = fromLive ? "Live entry" : "Sandbox entry and Live redirect";
  await page.goto("https://" + (fromLive ? live : sandbox) + "/?view=keys");
  await password.waitFor();
  assert.equal(new URL(page.url()).origin, "https://" + live);
  phase = "Live password";
  await password.fill(process.env.OWNER_PASSWORD);
  await page.locator('button[type="submit"]').click();
  phase = "Live MFA";
  const mfa = page.locator('input[autocomplete="one-time-code"]');
  await mfa.waitFor();
  const otp = new TOTP({ secret: Secret.fromBase32(process.env.SSO_TEST_MFA_SECRET) });
  await mfa.fill(otp.generate());
  await page.locator('button[type="submit"]').click();
  if (fromLive) {
    await dashboard(live, "API keys", "keys");
    await switchTo("Sandbox");
  }
  await dashboard(sandbox, "API keys", "keys");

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

  await switchTo("Live");
  await dashboard(live, "API keys", "keys");
  await button("Transactions").click();
  await dashboard(live, "Transactions", "transactions");
  await switchTo("Sandbox");
  await dashboard(sandbox, "Transactions", "transactions");
  phase = "reload Sandbox";
  await page.reload();
  await dashboard(sandbox, "Transactions", "transactions");
  if (fromLive) {
    await switchTo("Live");
    await dashboard(live, "Transactions", "transactions");
  }
  assert.equal(passwordPosts, 2); // One password check and one second factor.
  phase = "global sign-out";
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
  console.log("PASS one Live login and MFA, Sandbox keys, both switches, transaction history, reload, host-only cookies, global logout and replay rejection");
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
