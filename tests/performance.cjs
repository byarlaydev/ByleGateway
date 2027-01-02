// Local production build only. Start a private fixture API and a temporary Next server.
// Run after npm run build with Playwright and Chrome installed. No provider traffic.
const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { spawn } = require("node:child_process");
const { resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { chromium } = require("playwright");

const id = "a".repeat(64), short = "b".repeat(64);
let busy = true;
const shop = { id: "shop", name: "Example Shop", active: true, created_at: new Date().toISOString() };
const payment = {
  id: "00000000-0000-0000-0000-000000000001", order_id: "demo-1", amount: "1000", currency: "MMK", description: "Test",
  status: "PENDING", app_id: shop.id, app_name: shop.name, created_at: shop.created_at,
};
const api = http.createServer((req, res) => {
  const route = new URL(req.url, "http://localhost").pathname;
  const json = data => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
  if (req.method === "GET") {
    if (route === "/admin/sessions/current") return json({ authenticated: true });
    if (route === "/admin/overview") return json({
      apps: [shop], payments: [payment], total: 1, mode: "live", configured: true,
      activity: [], summary: { total: "1", successful: "0", volume: "0", pending: "1" },
    });
    if (route === "/admin/setup") return json({});
    if (route === "/admin/mcp-tokens") return json({ tokens: [] });
    if (route === "/admin/payments/" + payment.id + "/events") return json({ events: [], deliveries: [] });
    if (route === "/public/checkout/" + short) {
      if (busy) {
        busy = false;
        return res.writeHead(429, { "Retry-After": "2" }).end();
      }
      return json({ ...payment, qr: "short-test", checkout_expires_at: new Date(Date.now() + 2000).toISOString() });
    }
    if (route === "/public/checkout/" + id || route === "/admin/payments/" + payment.id + "/current") return json({
      ...payment, qr: "synthetic-qr-only", checkout_expires_at: new Date(Date.now() + 600000).toISOString(),
    });
  }
  res.writeHead(404).end();
});

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function sample(browser, origin, checkout, warmup) {
  const context = await browser.newContext(checkout
    ? { viewport: {width: 390, height: 844}, deviceScaleFactor: 2, isMobile: true }
    : { viewport: {width: 1320, height: 900} });
  if (!checkout) await context.addCookies([{ url: origin, name: "byle_session", value: id }]);
  const page = await context.newPage();
  const client = await context.newCDPSession(page);
  await client.send("Network.enable");
  await client.send("Network.setCacheDisabled", { cacheDisabled: true });
  await client.send("Network.emulateNetworkConditions", {
    offline: false, latency: 40, downloadThroughput: 750000, uploadThroughput: 375000,
  });
  await page.addInitScript(() => {
    window.cls = 0;
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) if (!e.hadRecentInput) window.cls += e.value;
    }).observe({ type: "layout-shift", buffered: true });
    new PerformanceObserver(list => {
      window.lcp = list.getEntries().at(-1).startTime;
    }).observe({ type: "largest-contentful-paint", buffered: true });
  });
  page.setDefaultTimeout(6000);
  await page.goto(origin + (checkout ? "/checkout/" + id : "/?view=transactions"));
  await page.waitForSelector(checkout ? ".payment-qr-code" : "tbody tr");
  const ready = await page.evaluate(() => performance.now());
  if (checkout) {
    await page.locator(".mmqr-logo").evaluate(img => img.decode());
    assert.match(await page.locator(".qr-download").getAttribute("href"), /^data:image\/png/);
  }
  await delay(150);
  const data = await page.evaluate(() => {
    const resources = performance.getEntriesByType("resource");
    const js = resources.filter(r => r.name.endsWith(".js"));
    const logo = document.querySelector(".mmqr-logo");
    return {
      js: js.reduce((n, r) => n + r.encodedBodySize, 0),
      request: resources.find(r => r.name.includes("/api/admin/overview") || r.name.includes("/api/checkout/"))?.startTime,
      logo: resources.find(r => r.name === logo?.currentSrc)?.encodedBodySize || 0,
      logoEnd: resources.find(r => r.name === logo?.currentSrc)?.responseEnd || 0,
      cls: window.cls, lcp: window.lcp, total: resources.reduce((n, r) => n + r.encodedBodySize, 0),
    };
  });
  if (warmup && checkout) {
    await page.getByText("Order details", { exact: true }).click();
    await page.locator(".mobile-order strong").waitFor();
    await page.goto(origin + "/checkout/" + short);
    await page.getByRole("button", { name: /Retry in/ }).waitFor();
    await page.getByRole("button", { name: "Retry connection" }).click();
    await page.locator(".payment-qr-code").waitFor();
    await page.getByText("Checkout window ended", { exact: true }).waitFor();
    assert.equal(await page.locator(".qr-download").count(), 0);
  } else if (warmup) {
    await page.getByRole("button", { name: "View demo-1" }).click();
    await page.locator(".payment-qr-code").waitFor();
    await page.getByRole("button", { name: "Close dialog" }).click();
    await page.getByRole("button", { name: "Integration", exact: true }).click();
    await page.getByRole("heading", { name: "AI integration prompt" }).waitFor();
    assert.ok((await page.getByLabel("AI agent integration prompt").inputValue()).includes(origin + "/mcp"));
  }
  await context.close();
  return { ...data, ready };
}

async function run() {
  const apiPort = await listen(api);
  const temp = http.createServer();
  const port = await listen(temp);
  await new Promise(done => temp.close(done));
  const origin = "http://127.0.0.1:" + port;
  const child = spawn(process.execPath, [require.resolve("next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", String(port)], {
    cwd: resolve(__dirname, "../apps/web"), stdio: "inherit",
    env: { ...process.env, API_ORIGIN: "http://127.0.0.1:" + apiPort, OWNER_TOKEN: "t".repeat(64),
      OWNER_PASSWORD: "p".repeat(32), BYLE_SSO_WORKSPACE: "", NEXT_TELEMETRY_DISABLED: "1" },
  });
  let browser;
  try {
    for (let tries = 0; tries < 60; tries++) {
      if (child.exitCode !== null) throw Error("Cannot start Next");
      if (await fetch(origin + "/login").then(r => r.ok, () => false)) break;
      await delay(100);
    }
    browser = await chromium.launch({ channel: "chrome", args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
    for (const checkout of [false, true]) {
      const results = [];
      for (let i = 0; i < 6; i++) {
        const result = await sample(browser, origin, checkout, i === 0);
        if (i) results.push(result);
      }
      const median = key => results.map(r => r[key]).sort((a, b) => a - b)[2];
      console.log(checkout ? "Checkout" : "Dashboard", Object.fromEntries(
        Object.keys(results[0]).map(key => [key, +median(key).toFixed(3)])));
      console.log("Ready ms", results.map(r => Math.round(r.ready)));
      assert.ok(median("ready") < 1200, "Slow first usable content under simulated network conditions");
      assert.ok(median("cls") <= 0.1 && median("lcp") <= 2500);
      assert.ok(median("js") > 0 && median("js") < (checkout ? 165 : 215) * 1024, "Initial JavaScript budget");
      if (checkout) {
        assert.ok(median("logo") > 0 && median("logo") < 20 * 1024, "Checkout logo budget");
        assert.ok(median("total") < 260 * 1024, "Checkout subresource budget");
      }
    }
  } finally {
    await browser?.close();
    child.kill();
    api.close();
  }
}
run().catch(e => { console.error(e); api.close(); process.exitCode = 1; });
