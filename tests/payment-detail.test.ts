import assert from "node:assert/strict";
import test from "node:test";
import { paymentDetailReader, type PaymentDetail } from "../apps/web/lib/payment-detail";

const payment = {
  id: "one", app_id: "app", app_name: "Store", order_id: "order",
  amount: "12500", currency: "MMK", status: "PENDING", qr: "fixture",
  description: "", created_at: "2026-11-04T12:00:00Z",
};

test("filtered-out transaction uses a local status read and hides stale QR while pending or unavailable", async () => {
  const history: (PaymentDetail | null)[] = [];
  let reads = 0, status = "PENDING";
  const reader = paymentDetailReader(async (path, method) => {
    reads++;
    assert.equal(path, "admin/payments/one/current");
    assert.equal(method, "GET");
    if (!status) throw Error("offline");
    return { ...payment, app_name: "", status, qr: status === "SUCCESS" ? undefined : "fixture" };
  }, value => history.push(value));
  await reader.open(payment);
  await reader.report([payment], reader.revision);
  assert.equal(reads, 1);
  assert.equal(history.at(-1)?.qr, "fixture");
  status = "SUCCESS";
  const updating = reader.report([], reader.revision);
  assert.equal(history.at(-1)?.sync, "checking");
  assert.equal(history.at(-1)?.qr, undefined);
  await updating;
  assert.equal(history.at(-1)?.status, "SUCCESS");
  assert.equal(reads, 2);
  status = "";
  await reader.report([], reader.revision);
  assert.equal(history.at(-1)?.sync, "unavailable");
  assert.equal(history.at(-1)?.qr, undefined);
});

test("stale loads cannot reopen a closed drawer, replace a new selection or undo a provider refresh", async () => {
  const history: (PaymentDetail | null)[] = [];
  let resolve!: (p: typeof payment) => void;
  const second = { ...payment, id: "two" };
  const reader = paymentDetailReader(async (path, method) => {
    if (path.includes("/one/")) return new Promise<typeof payment>(done => { resolve = done; });
    return { ...second, status: method === "POST" ? "SUCCESS" : "PENDING" };
  }, value => history.push(value));
  const old = reader.open(payment);
  reader.close();
  resolve(payment);
  await old;
  assert.equal(history.at(-1), null);
  const earlier = reader.open(payment);
  await reader.open(second);
  resolve(payment);
  await earlier;
  assert.equal(history.at(-1)?.id, second.id);
  const stale = reader.revision;
  await reader.refresh();
  await reader.report([second], stale);
  assert.equal(history.at(-1)?.status, "SUCCESS");
  reader.failed(reader.revision);
  assert.equal(history.at(-1)?.sync, "unavailable");
  assert.equal(history.at(-1)?.qr, undefined);
});

test("a report started during a provider check cannot restore an unpaid QR after confirmation", async () => {
  const history: (PaymentDetail | null)[] = [];
  let confirm!: (p: typeof payment) => void;
  const reader = paymentDetailReader(async (_, method) => {
    if (method === "POST") return new Promise<typeof payment>(done => { confirm = done; });
    return payment;
  }, value => history.push(value));
  await reader.open(payment);
  const checking = reader.refresh();
  const during = reader.revision;
  confirm({ ...payment, status: "SUCCESS", qr: "" });
  await checking;
  await reader.report([payment], during);
  assert.equal(history.at(-1)?.status, "SUCCESS");
  assert.ok(!history.at(-1)?.qr);
});
