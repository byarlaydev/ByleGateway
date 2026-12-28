import assert from "node:assert/strict";
import test from "node:test";
import { liveDashboardTarget, parseDashboardTarget, dashboardPath, defaultRange, environmentForHost } from "../apps/web/lib/workspace";

test("known dashboard hosts remain distinct", () => {
  assert.equal(environmentForHost("live-gateway.byle.me"), "live");
  assert.equal(environmentForHost("gateway.byle.me"), "sandbox");
  for (const host of [
    null,
    "localhost",
    "payment.byle.me",
    "gateway.byle.me.invalid",
    "gateway.byle.me:8080",
  ])
    assert.equal(environmentForHost(host), null);
});

test("retired dashboards lead only to Live and do not forward app or sign-in details", () => {
  const legacy = "gateway.byle.me", live = "live-gateway.byle.me";
  const params = new URLSearchParams("view=transactions&code=secret&return=https://example.org&search=private");
  const target = parseDashboardTarget(params)!;
  assert.equal(liveDashboardTarget(legacy, "sandbox", target), "https://" + live + "/?view=transactions");
  assert.equal(liveDashboardTarget(live, "live", target), null);
  const scoped = parseDashboardTarget({ view: "keys", appRef: "f".repeat(64), home: "sandbox" })!;
  assert.equal(liveDashboardTarget(live, "live", scoped), "https://" + live + "/");
  assert.equal(liveDashboardTarget(legacy, null, scoped), "https://" + live + "/");
  assert.equal(liveDashboardTarget(live, "live", parseDashboardTarget({ view:"keys", appRef:"f".repeat(64), home:"live" })!), null);
});

test("history defaults to the widest supported date range", () => {
  assert.equal(defaultRange("Transactions"), "365");
  assert.equal(defaultRange("Overview"), "30");
  assert.equal(dashboardPath(true), "/?view=transactions");
  assert.equal(dashboardPath(false), "/");
  assert.equal(dashboardPath(false, true), "/?view=keys");
});
