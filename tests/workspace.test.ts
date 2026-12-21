import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EnvironmentSwitch } from "../apps/web/components/environment-switch";
import { dashboardPath, defaultRange, environmentForHost } from "../apps/web/lib/workspace";

test("only Byle dashboard hosts offer live and sandbox switching", () => {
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

test("switching environments carries the history view to the other dashboard", () => {
  for (const current of ["live", "sandbox"] as const) {
    const dest = current === "live" ? "gateway.byle.me" : "live-gateway.byle.me";
    for (const transactions of [true, false]) {
      const html = renderToStaticMarkup(
        createElement(EnvironmentSwitch, { current, transactions }),
      );
      assert.match(html, current === "live" ? /Live<\/span>/ : /Sandbox<\/span>/);
      assert.ok(
        html.includes(`href="https://${dest}${transactions ? "/?view=transactions" : "/"}"`),
      );
      assert.match(html, /referrerPolicy="no-referrer"/i);
      assert.equal(html.match(/href=/g)?.length, 1);
    }
  }
});

test("history defaults to the widest supported date range", () => {
  assert.equal(defaultRange("Transactions"), "365");
  assert.equal(defaultRange("Overview"), "30");
  assert.equal(dashboardPath(true), "/?view=transactions");
  assert.equal(dashboardPath(false), "/");
  assert.equal(dashboardPath(false, true), "/?view=keys");
});
