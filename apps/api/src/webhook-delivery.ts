import { ConflictException } from "@nestjs/common";
import { auditLog } from "./audit";
import { db, transaction } from "./db";
import { event } from "./payments";
import { batchWebhookSender, type sendWebhook } from "./webhooks";

export function requestWebhookResend(id: string) {
  return transaction(async (client) => {
    // Preserve the original payload, destination and event ID. Revoke an
    // expired claim before its old worker can report a result for this run.
    const { rows: [delivery] } = await client.query(
      `WITH target AS (
        SELECT d.id FROM webhook_deliveries d JOIN apps a ON a.id=d.app_id
        WHERE d.id=$1 AND a.deleted_at IS NULL FOR SHARE OF a
      )
      UPDATE webhook_deliveries SET state='PENDING',attempts=0,next_attempt_at=now(),
        last_error=NULL,last_status=NULL,delivered_at=NULL,lease_id=NULL,lease_until=NULL
      WHERE id IN (SELECT id FROM target) AND (lease_until IS NULL OR lease_until<now())
      RETURNING payment_id`,
      [id],
    );
    if (!delivery) throw new ConflictException("Delivery unavailable or in progress");
    await event(delivery.payment_id, "webhook.resend_requested", { deliveryId: id }, client);
    await auditLog("delivery.resend", { deliveryId: id }, client);
    return { queued: true };
  });
}

export async function deliverWebhooks(deliver?: typeof sendWebhook) {
  const { rows: deliveries } = await db.query(
    `UPDATE webhook_deliveries SET lease_until=now()+interval '60 seconds',lease_id=gen_random_uuid()
     WHERE id IN (
       SELECT id FROM webhook_deliveries WHERE state='PENDING' AND next_attempt_at<=now()
         AND (lease_until IS NULL OR lease_until<now())
       ORDER BY next_attempt_at LIMIT 5 FOR UPDATE SKIP LOCKED
     ) RETURNING id,lease_id,url,secret,payload,event_id`,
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
      WHERE d.id=r.id AND d.lease_id=r.lease AND d.state='PENDING'
      RETURNING d.id,d.payment_id,d.last_status,d.state
    )
    INSERT INTO payment_events(id,payment_id,kind,data)
    SELECT gen_random_uuid(),payment_id,'webhook.attempt',
      jsonb_build_object('deliveryId',id,'httpStatus',last_status,'delivered',state='DELIVERED') FROM saved
  `, [JSON.stringify(results)]);
}
