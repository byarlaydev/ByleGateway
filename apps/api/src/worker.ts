import { db } from "./db";
import { reconcileClaimed } from "./payments";
import { batchWebhookSender, type sendWebhook } from "./webhooks";
import { deliverTelegram } from "./telegram";
export async function tick(deliver?: typeof sendWebhook) {
  await db.query(
    "INSERT INTO gateway_runtime(id,last_tick_at) VALUES('worker',now()) ON CONFLICT(id) DO UPDATE SET last_tick_at=now()",
  );
  const { rows: payments } = await db.query(
    `UPDATE payments SET check_lease_until=now()+interval '90 seconds' WHERE id IN (
       SELECT id FROM payments WHERE next_check_at<=now()
         AND (check_lease_until IS NULL OR check_lease_until<now())
         AND (callback_check_id IS NOT NULL OR (status IN ('CREATING','PENDING')
              AND (dispatch_pending OR created_at>now()-interval '7 days')))
       ORDER BY next_check_at LIMIT 5 FOR UPDATE SKIP LOCKED
     ) RETURNING id,amount,dispatch_pending,callback_check_id`,
  );
  await reconcileClaimed(payments);
  const { rows: deliveries } = await db.query(
    `UPDATE webhook_deliveries SET lease_until=now()+interval '60 seconds',lease_id=gen_random_uuid() WHERE id IN (SELECT id FROM webhook_deliveries WHERE state='PENDING' AND next_attempt_at<=now() AND (lease_until IS NULL OR lease_until<now()) ORDER BY next_attempt_at LIMIT 5 FOR UPDATE SKIP LOCKED) RETURNING id,lease_id,url,secret,payload,event_id`,
  );
  if (!deliveries.length) return;
  const send = deliver ?? await batchWebhookSender(deliveries.map((d) => d.url));
  const results = await Promise.all(
    deliveries.map(async (d) => {
      let status: number | null = null;
      try {
        status = await send(d.url, d.secret, d.payload, d.event_id);
      } catch {}
      return { id: d.id, lease: d.lease_id, status, ok: status !== null && status >= 200 && status < 300 };
    }),
  );
  // Record attempts only for leases still owned by this batch. A stale
  // delivery cannot overwrite a newer attempt or add a misleading event.
  await db.query(`
    WITH saved AS (
      UPDATE webhook_deliveries d SET attempts=attempts+1,
        state=CASE WHEN r.ok THEN 'DELIVERED' WHEN attempts+1>=10 THEN 'FAILED' ELSE 'PENDING' END,
        last_status=r.status,last_error=CASE WHEN r.ok THEN NULL ELSE 'Endpoint did not acknowledge delivery' END,
        delivered_at=CASE WHEN r.ok THEN now() ELSE NULL END,
        next_attempt_at=now()+make_interval(secs=>LEAST(3600,30*power(2,LEAST(attempts,7)))::int),
        lease_until=NULL,lease_id=NULL
      FROM jsonb_to_recordset($1) r(id uuid,lease uuid,status int,ok boolean)
      WHERE d.id=r.id AND d.lease_id=r.lease
      RETURNING d.id,d.payment_id,d.last_status,d.state
    )
    INSERT INTO payment_events(id,payment_id,kind,data)
    SELECT gen_random_uuid(),payment_id,'webhook.attempt',
      jsonb_build_object('deliveryId',id,'httpStatus',last_status,'delivered',state='DELIVERED') FROM saved
  `, [JSON.stringify(results)]);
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
