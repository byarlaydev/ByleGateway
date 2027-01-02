import assert from "node:assert/strict";
import test from "node:test";
import { dashboardReports, reportView, type ReportSnapshot } from "../apps/web/lib/dashboard-reports";
import type { Report } from "../apps/web/components/models";
import { paymentDetailReader } from "../apps/web/lib/payment-detail";

const all = "app=all&days=30", filtered = "app=store&days=7";
const report: Report = {
  mode: "live", configured: true, total: 1, activity: [], apps: [],
  summary: { total: "1", successful: "1", volume: "12500", pending: "0" },
  payments: [{ id: "1", app_id: "store", app_name: "Store", order_id: "order",
    amount: "12500", currency: "MMK", status: "SUCCESS", description: "", created_at: "2026-11-04T12:00:00Z" }],
};

function dashboard() {
  const requests: { query: string; signal: AbortSignal; resolve(data: Report): void; reject(error: Error): void }[] = [];
  const history: ReportSnapshot[] = [];
  const details = paymentDetailReader(async () => report.payments[0], () => {});
  const reader = dashboardReports(
    (query, signal) => new Promise<Report>((resolve, reject) => requests.push({ query, signal, resolve, reject })),
    details, state => history.push(state),
  );
  return { reader, requests, history };
}

test("dashboard coalesces overlapping refreshes and discards superseded reports", async () => {
  const { reader, requests, history } = dashboard();
  const stop = reader.watch(all);
  const first = reader.refresh(), second = reader.refresh();
  assert.equal(requests.length, 1);
  stop();
  reader.watch(filtered);
  const latest = reader.refresh();
  assert.ok(requests[0].signal.aborted);
  requests[1].resolve(report);
  await latest;
  requests[0].resolve({ ...report, total: 100 });
  await Promise.all([first, second]);
  assert.equal(history.at(-1)?.result?.query, filtered);
  assert.equal(history.at(-1)?.result?.report.total, 1);
  assert.equal(history.at(-1)?.refreshing, false);
});

test("a mutation from a previous screen refreshes only the current query after the write", async () => {
  const { reader, requests, history } = dashboard();
  const stop = reader.watch(all);
  const afterChange = reader.changed;
  stop();
  const leave = reader.watch(filtered);
  const old = reader.refresh();
  const fresh = afterChange();
  assert.deepEqual(requests.map(r => r.query), [filtered, filtered]);
  assert.ok(requests[0].signal.aborted);
  requests[1].resolve(report);
  await fresh;
  requests[0].reject(Error("old response"));
  await old;
  assert.equal(history.at(-1)?.failure, undefined);
  assert.equal(history.at(-1)?.result?.report.total, 1);
  leave();
  await reader.refresh();
  await afterChange();
  assert.equal(requests.length, 2);
});

test("failed filter loads never reuse other payments, but an unchanged report survives a network error", async () => {
  const { reader, requests, history } = dashboard();
  reader.watch(all);
  let loading = reader.refresh();
  requests[0].resolve(report);
  await loading;
  let view = reportView(history.at(-1)!, all);
  assert.equal(view.transactions?.total, 1);
  view = reportView(history.at(-1)!, filtered);
  assert.equal(view.transactions, undefined);
  assert.equal(view.summary, undefined);
  assert.equal(reportView(history.at(-1)!, all + "&search=unknown").summary?.total, 1);
  reader.watch(filtered);
  loading = reader.refresh();
  requests[1].reject(Error("offline"));
  await loading;
  view = reportView(history.at(-1)!, filtered);
  assert.equal(view.error, "offline");
  assert.equal(view.transactions, undefined);
  assert.equal(reportView(history.at(-1)!, all).error, undefined);
  reader.watch(all);
  loading = reader.refresh();
  requests[2].reject(Error("offline"));
  await loading;
  assert.equal(reportView(history.at(-1)!, all).transactions?.total, 1);
  loading = reader.refresh();
  requests[3].reject(Object.assign(Error("App missing"), { scopeError: "missing" }));
  await loading;
  assert.equal(history.at(-1)?.result, undefined);
});

test("an unavailable refresh cannot resurrect a deleted app or display another workspace", async () => {
  const { reader, requests, history } = dashboard();
  reader.watch(all);
  const first = reader.refresh();
  requests[0].resolve({ ...report, apps: [
    { id: "store", name: "Store", key_prefix: "fake", active: true, created_at: "2026-11-04T12:00:00Z" },
  ] });
  await first;
  assert.equal(reportView(history.at(-1)!, "appRef=other&days=30").workspace, undefined);
  const afterDelete = reader.changed("store");
  requests[1].reject(Error("offline"));
  await afterDelete;
  assert.deepEqual(reportView(history.at(-1)!, all).workspace?.apps, []);
});

test("navigation skips the typing delay even when a search is active", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { reader, requests } = dashboard();
  const stop = reader.watch(all);
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(r => r.query), [all]);
  stop();
  const query = filtered + "&search=demo";
  const leave = reader.watch(query);
  t.mock.timers.tick(199);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  leave();
  const next = query + "&page=2";
  reader.watch(next);
  t.mock.timers.tick(0);
  assert.deepEqual(requests.map(r => r.query), [all, query, next]);
});

test("typing replaces the initial report and an immediate refresh consumes the scheduled read", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { reader, requests } = dashboard();
  const clear = reader.watch(all + "&search=d");
  t.mock.timers.tick(100);
  clear();
  const typed = all + "&search=de";
  reader.watch(typed);
  t.mock.timers.tick(200);
  assert.deepEqual(requests.map(r => r.query), [typed]);
  const first = reader.refresh();
  requests[0].resolve(report);
  await first;
  const stop = reader.watch(all);
  const resume = reader.refresh();
  requests[1].resolve(report);
  await resume;
  t.mock.timers.tick(200);
  assert.equal(requests.length, 2);
  stop();
});

test("retry reissues a read even if the first request fails before sending", async () => {
  const history: ReportSnapshot[] = [];
  let attempts = 0;
  const reader = dashboardReports(() => {
    if (++attempts === 1) throw Error("request unavailable");
    return Promise.resolve(report);
  }, paymentDetailReader(async () => report.payments[0], () => {}), state => history.push(state));
  reader.watch(all);
  await reader.refresh();
  assert.equal(history.at(-1)?.failure?.message, "request unavailable");
  await reader.refresh();
  assert.equal(history.at(-1)?.result?.report.total, 1);
});
