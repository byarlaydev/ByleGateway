import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { db } from "./db";
import { validTransition } from "./rules";
import { provider, upstream, providerReference } from "./provider";
import { queueTelegram } from "./telegram";
export const uuid = (id: string) => {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  )
    throw new BadRequestException("Invalid identifier");
  return id;
};
export async function event(
  paymentId: string,
  kind: string,
  data: object = {},
  client: Pick<typeof db, "query"> = db,
) {
  const id = randomUUID();
  await client.query(
    "INSERT INTO payment_events(id,payment_id,kind,data) VALUES($1,$2,$3,$4)",
    [id, paymentId, kind, JSON.stringify(data)],
  );
  return id;
}
export function checkout(payment: Record<string, any>) {
  const { checkout_token, ...record } = payment;
  return {
    ...record,
    checkout_expires_at: new Date(Math.min(new Date(payment.checkout_expires_at).getTime(), new Date(payment.created_at).getTime() + 15 * 60000)).toISOString(),
    checkout_url: checkout_token
      ? `${(process.env.CHECKOUT_ORIGIN || "http://127.0.0.1:3000").replace(/\/$/, "")}/checkout/${checkout_token}`
      : null,
  };
}
export async function find(id: string, appId?: string) {
  const { rows } = await db.query<Payment>(
    "SELECT * FROM payments WHERE id=$1 AND ($2::uuid IS NULL OR app_id=$2)",
    [uuid(id), appId || null],
  );
  if (!rows[0]) throw new NotFoundException("Payment not found");
  return rows[0];
}
export async function cancelPayment(id: string, appId: string) {
  const payment = await find(id, uuid(appId));
  if (!["CREATING", "PENDING"].includes(payment.status)) return payment;

  await event(payment.id, "merchant.cancel_requested");
  try {
    await upstream(() =>
      provider().cancel({
        orderId: providerReference(payment.id),
        nonce: Date.now().toString(),
      }),
    );
  } catch {
    // A timeout can mean cancellation took effect, or the customer already paid.
    await event(payment.id, "provider.cancel_unconfirmed");
  }
  // Only the verified lookup may change status and queue the merchant webhook.
  return reconcileKnown(payment);
}

type PaymentRef = { id: string; amount: string };
type Payment = PaymentRef & {
  app_id: string; status: string; order_id: string; currency: string;
  [field: string]: unknown;
};
export async function reconcile(id: string, appId?: string) {
  return reconcileKnown(await find(id, appId));
}

export async function reconcileCallback(id: string) {
  const payment = await find(id);
  await event(payment.id, "callback.verified");
  return reconcileKnown(payment);
}

function failureMessage(error: unknown) {
  return error instanceof ConflictException
    ? "Provider payment details do not match; review required"
    : "Provider lookup failed; retry scheduled";
}

async function reconcileKnown(payment: PaymentRef) {
  try {
    const observation = await lookup(payment);
    return (await applyObservations([observation]))[0];
  } catch (error) {
    const message = failureMessage(error);
    await db.query("UPDATE payments SET last_error=$2 WHERE id=$1", [payment.id, message]);
    await event(payment.id, "reconciliation.failed", { message });
    throw error;
  }
}

async function lookup(payment: PaymentRef) {
  const result = await upstream(() =>
    provider().get({ orderId: providerReference(payment.id), nonce: Date.now().toString() }),
  );
  if (
    ![
      "PENDING",
      "SUCCESS",
      "FAILED",
      "EXPIRED",
      "CANCELLED",
      "REFUNDED",
    ].includes(result?.status)
  )
    throw new ServiceUnavailableException("Unknown provider payment status");
  if (
    !result ||
    result.orderId !== providerReference(payment.id) ||
    Number(result.amount) !== Number(payment.amount) ||
    ("currency" in result && result.currency !== "MMK")
  )
    throw new ConflictException("Provider payment details do not match");
  // A malformed QR must fail only this lookup, before building the SQL batch.
  if (result.qr != null && (typeof result.qr !== "string" || /[\u0000\uD800-\uDFFF]/u.test(result.qr)))
    throw new ServiceUnavailableException("Invalid provider payment QR");
  return { id: payment.id, status: result.status, qr: result.qr || null };
}

type Observation = Awaited<ReturnType<typeof lookup>>;

// The lease already returned the immutable amount and ID. Keep network calls
// outside the transaction and isolate a failed lookup from successful ones.
export async function reconcileClaimed(payments: PaymentRef[]) {
  const results = await Promise.allSettled(payments.map(lookup));
  const observations: Observation[] = [];
  const failures: {id: string; message: string}[] = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") observations.push(result.value);
    else failures.push({ id: payments[i].id, message: failureMessage(result.reason) });
  });
  if (observations.length) await applyObservations(observations);
  if (failures.length) {
    await db.query(`
      WITH failed AS (
        UPDATE payments p SET check_attempts=check_attempts+1,
          last_error='Provider reconciliation failed; inspect merchant portal',last_checked_at=now(),
          next_check_at=now()+make_interval(secs=>LEAST(3600,30*power(2,LEAST(check_attempts,7)))::int),
          check_lease_until=NULL
        FROM jsonb_to_recordset($1) f(id uuid,message text)
        WHERE p.id=f.id AND p.status IN ('CREATING','PENDING') AND p.check_lease_until IS NOT NULL
        RETURNING p.id,f.message
      )
      INSERT INTO payment_events(id,payment_id,kind,data)
      SELECT gen_random_uuid(),id,'reconciliation.failed',jsonb_build_object('message',message) FROM failed
    `, [JSON.stringify(failures)]);
  }
}

async function applyObservations(observations: Observation[]) {
  const byId = new Map(observations.map(result => [result.id, result]));
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    // Callbacks may have settled any payment during the network lookup. Lock
    // in a consistent order and re-evaluate transitions against current state.
    const { rows: current } = await client.query<Payment>(
      "SELECT id,app_id,order_id,status,currency,amount FROM payments WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",
      [[...byId.keys()]],
    );
    if (current.length !== byId.size) throw new NotFoundException("Payment not found");
    const updates = current.map(payment => {
      const result = byId.get(payment.id)!;
      const accepted = validTransition(payment.status, result.status);
      return { ...result, accepted, previous: payment.status, appId: payment.app_id };
    });
    const { rows } = await client.query<Payment>(`
      UPDATE payments p SET
        last_checked_at=now(),check_lease_until=NULL,
        status=CASE WHEN u.accepted THEN u.status ELSE p.status END,
        qr=CASE WHEN u.accepted THEN COALESCE(u.qr,p.qr) ELSE p.qr END,
        updated_at=CASE WHEN u.accepted THEN now() ELSE p.updated_at END,
        check_attempts=CASE WHEN u.accepted THEN 0 ELSE p.check_attempts END,
        next_check_at=now()+CASE WHEN u.accepted THEN interval '60 seconds' ELSE interval '1 hour' END,
        last_error=CASE WHEN u.accepted OR u.status='PENDING' THEN NULL
          ELSE 'Provider reported a conflicting terminal state; review merchant portal' END
      FROM jsonb_to_recordset($1) u(id uuid,status text,qr text,accepted boolean)
      WHERE p.id=u.id RETURNING p.*
    `, [JSON.stringify(updates)]);
    const events = updates.filter(u => u.status !== u.previous).map(u => ({
      id: randomUUID(), payment_id: u.id, app_id: u.appId, status: u.status,
      kind: u.accepted ? "payment.status_changed" : "payment.transition_ignored",
      data: { from: u.previous, to: u.status },
    }));
    if (events.length) {
      await client.query(`
        INSERT INTO payment_events(id,payment_id,kind,data)
        SELECT id,payment_id,kind,data FROM jsonb_to_recordset($1) e(id uuid,payment_id uuid,kind text,data jsonb)
      `, [JSON.stringify(events)]);
      const changes = events.filter(e => e.kind === "payment.status_changed");
      if (changes.length) {
        await queueTelegram(client, changes);
        // Snapshot the current destination and signing secret under the same
        // application lock used by key rotation and deletion.
        await client.query(`
          WITH destinations AS (
            SELECT id,webhook_url,webhook_secret FROM apps WHERE id=ANY($1::uuid[])
            ORDER BY id FOR SHARE
          )
          INSERT INTO webhook_deliveries(id,event_id,app_id,payment_id,url,secret,payload)
          SELECT gen_random_uuid(),e.id,a.id,p.id,a.webhook_url,a.webhook_secret,
            json_build_object('id',e.id,'type','payment.status_changed','createdAt',$3::text,
              'data',json_build_object('id',p.id,'orderId',p.order_id,'amount',p.amount::text,
                'currency',p.currency,'status',p.status))::text
          FROM jsonb_to_recordset($2) e(id uuid,payment_id uuid)
          JOIN payments p ON p.id=e.payment_id JOIN destinations a ON a.id=p.app_id
          WHERE NULLIF(a.webhook_url,'') IS NOT NULL AND NULLIF(a.webhook_secret,'') IS NOT NULL
        `, [changes.map(e => e.app_id), JSON.stringify(changes), new Date().toISOString()]);
      }
    }
    await client.query("COMMIT");
    return rows;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
