import type { Payment } from "../components/models";

export type PaymentDetail = Payment & { sync: "checking" | "ready" | "unavailable" };

// A report can drop the open transaction when its status or page changes.
// Keep only the selected ID in sync, and ignore old requests after a change.
export function paymentDetailReader(
  api: (path: string, method: string) => Promise<Payment>,
  publish: (detail: PaymentDetail | null) => void,
) {
  let selected: Payment | null = null;
  let revision = 0;
  let refreshing = false;

  async function read(rows: Payment[], provider = false) {
    if (!selected || refreshing) return;
    const payment = selected;
    const request = ++revision;
    const listed = rows.find(row => row.id === payment.id);
    if (!listed) publish({ ...payment, qr: undefined, sync: "checking" });
    refreshing = provider;
    try {
      const current = listed ?? await api(
        `admin/payments/${payment.id}/${provider ? "refresh" : "current"}`, provider ? "POST" : "GET",
      );
      if (request !== revision) return;
      if (current.id !== payment.id || current.app_id !== payment.app_id)
        throw new Error("Payment details do not match the selected transaction.");
      selected = { ...current, app_name: current.app_name ?? payment.app_name };
      publish({ ...selected, sync: "ready" });
    } catch (error) {
      if (request !== revision) return;
      publish({ ...payment, qr: undefined, sync: "unavailable" });
      if (provider) throw error;
    } finally {
      if (provider && request === revision) {
        // A list request started mid-check may still carry the previous QR.
        revision++;
        refreshing = false;
      }
    }
  }

  return {
    get revision() { return revision; },
    open(payment: Payment) {
      selected = payment;
      refreshing = false;
      return read([]);
    },
    close() {
      revision++;
      selected = null;
      refreshing = false;
      publish(null);
    },
    report(rows: Payment[], atStart: number) {
      if (atStart === revision) return read(rows);
    },
    failed(atStart: number) {
      if (selected && !refreshing && atStart === revision) {
        revision++;
        publish({ ...selected, qr: undefined, sync: "unavailable" });
      }
    },
    refresh() { return read([], true); },
  };
}
