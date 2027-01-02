import { ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { randomBytes, randomUUID } from "node:crypto";
import { db } from "./db";
import { checkout, find } from "./payments";
import { provider, providerReference, upstream, validateProviderPayment } from "./provider";
import { assertSame, paymentInput, publicHttpsOrigin } from "./rules";

export async function createPayment(appId: string, keyHash: string, body: Record<string, unknown>) {
  const input = paymentInput(body);
  if (
    process.env.NODE_ENV === "production" &&
    (!publicHttpsOrigin(process.env.PUBLIC_API_URL) ||
      !publicHttpsOrigin(process.env.CHECKOUT_ORIGIN))
  )
    throw new ServiceUnavailableException(
      "Configure your real HTTPS API and checkout origins before creating payments",
    );
  const sdk = provider();
  let id = randomUUID();
  const { rows } = await db.query(
    // Revalidate the key under a shared lock so a concurrent deletion cannot miss this payment.
    `WITH authorized AS (
      SELECT id FROM apps WHERE id=$2 AND active AND key_hash=$7 AND deleted_at IS NULL FOR SHARE
    ), created AS (
      INSERT INTO payments(id,app_id,order_id,amount,description,checkout_token,dispatch_pending)
      SELECT $1,id,$3,$4,$5,$6,true FROM authorized
      ON CONFLICT(app_id,order_id) DO NOTHING RETURNING id,amount,currency
    )
    INSERT INTO payment_events(id,payment_id,kind,data)
    SELECT gen_random_uuid(),id,'payment.created',jsonb_build_object('amount',amount,'currency',currency)
    FROM created RETURNING payment_id`,
    [
      id,
      appId,
      input.orderId,
      input.amount,
      input.description,
      randomBytes(32).toString("hex"),
      keyHash,
    ],
  );
  if (!rows[0]) {
    const {
      rows: [existing],
    } = await db.query(
      `SELECT p.* FROM payments p JOIN apps a ON a.id=p.app_id
       WHERE p.app_id=$1 AND p.order_id=$2 AND a.active AND a.key_hash=$3 AND a.deleted_at IS NULL`,
      [appId, input.orderId, keyHash],
    );
    if (!existing) throw new UnauthorizedException();
    assertSame(existing, input);
    if (!existing.dispatch_pending) return checkout(existing);
    id = existing.id;
  }
  // Consume the right to dispatch exactly once, atomically with its audit
  // event. After commit even a crash before the network call is ambiguous.
  const claim = await db.query(
    `WITH started AS (
      UPDATE payments SET dispatch_pending=false,next_check_at=now()+interval '30 seconds'
      WHERE id=$1 AND app_id=$2 AND status='CREATING' AND dispatch_pending
        AND next_check_at>now() AND checkout_expires_at>now()
        AND EXISTS(SELECT 1 FROM apps WHERE id=$2 AND active AND key_hash=$3 AND deleted_at IS NULL FOR SHARE)
      RETURNING id
    )
    INSERT INTO payment_events(id,payment_id,kind)
    SELECT gen_random_uuid(),id,'provider.create_started' FROM started`,
    [id, appId, keyHash],
  );
  if (!claim.rowCount) return checkout(await find(id, appId));
  // Never re-dispatch an ambiguous payment. A verified callback can settle
  // this reservation during pay(), so record the attempt and update its
  // projection atomically, giving the authoritative lookup priority.
  let response;
  try {
    response = await upstream(() =>
      sdk.pay({
        orderId: providerReference(id),
        amount: input.amount,
        currency: "MMK",
        customMessage: input.description,
        callbackUrl: `${process.env.PUBLIC_API_URL}/webhooks/mmpay`,
      }),
    );
    const { status, qr } = validateProviderPayment({ id, amount: input.amount }, response);
    if (status !== "PENDING" || !qr)
      throw new ServiceUnavailableException("No payable QR returned");
  } catch {
    const message = response
      ? "Invalid creation response; reconciliation scheduled"
      : "Creation outcome unknown; reconciliation scheduled";
    const payment = await recordAttempt(id, appId, { message });
    if (payment.status !== "CREATING") return checkout(payment);
    throw new ServiceUnavailableException(message);
  }
  return checkout(await recordAttempt(id, appId, {
    qr: response.qr,
    vendorQrRefId: response.vendorQrRefId,
  }));
}

async function recordAttempt(
  id: string,
  appId: string,
  outcome: { message: string } | { qr: string; vendorQrRefId?: string },
) {
  const failure = "message" in outcome;
  const vendor = !failure && outcome.vendorQrRefId;
  const data = failure ? outcome : {
    status: "PENDING",
    vendorQrRefId: typeof vendor === "string" && !/[\u0000\uD800-\uDFFF]/u.test(vendor) ? vendor : undefined,
  };
  const { rows } = await db.query(
    `WITH logged AS (
       INSERT INTO payment_events(id,payment_id,kind,data) VALUES(gen_random_uuid(),$1,$2,$3)
     )
     UPDATE payments SET
       qr=COALESCE(qr,$4),
       status=CASE WHEN $4::text IS NULL THEN status ELSE 'PENDING' END,
       updated_at=CASE WHEN $4::text IS NULL THEN updated_at ELSE now() END,
       last_error=COALESCE(last_error,$5)
     WHERE id=$1 AND app_id=$6 AND (status='CREATING'
       OR (status='PENDING' AND qr IS NULL AND $4::text IS NOT NULL))
     RETURNING *`,
    [id, failure ? "provider.create_failed" : "provider.create_completed", JSON.stringify(data),
      failure ? null : outcome.qr, failure ? outcome.message : null, appId],
  );
  return rows[0] ?? await find(id, appId);
}
