import { db } from "./db";
import { reconcileDuePayments } from "./payments";
import type { sendWebhook } from "./webhooks";
import { deliverWebhooks } from "./webhook-delivery";
import { deliverTelegram } from "./telegram";
export async function tick(deliver?: typeof sendWebhook) {
  await db.query(
    "INSERT INTO gateway_runtime(id,last_tick_at) VALUES('worker',now()) ON CONFLICT(id) DO UPDATE SET last_tick_at=now()",
  );
  await reconcileDuePayments();
  await deliverWebhooks(deliver);
}
export function startWorker() {
  // Telegram outages and backoff must never stall provider or webhook checks.
  let notifying = false;
  const notifications = setInterval(async () => {
    if (notifying) return;
    notifying = true;
    try {
      await deliverTelegram();
    } catch {
      console.error("Telegram delivery check failed");
    } finally {
      notifying = false;
    }
  }, 2000);
  notifications.unref();
  // A failed cleanup must never interrupt payment reconciliation.
  const clearExpiredKeys = () => {
    void db.query(
      "UPDATE apps SET mcp_sealed_key=NULL WHERE mcp_sealed_key IS NOT NULL AND created_at<=now()-interval '1 hour'",
    ).catch(() => console.error("Expired key cleanup failed"));
  };
  const cleanup = setInterval(clearExpiredKeys, 60000);
  cleanup.unref();
  clearExpiredKeys();
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await tick();
    } catch {
      console.error("Worker tick failed; will retry");
    } finally {
      running = false;
    }
  };
  const timer = setInterval(run, 10000);
  timer.unref();
  void run();
  return () => {
    clearInterval(timer);
    clearInterval(notifications);
    clearInterval(cleanup);
  };
}
