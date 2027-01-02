import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { db, transaction } from "./db";
import { validTransition } from "./rules";
import { provider, upstream, providerReference, validateProviderPayment } from "./provider";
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
// A closed display window is not a final provider status. Every reader
// may continue to report the status, but none should offer an unusable QR.
function checkoutDisplay(payment: Record<string, any>) {
  const deadline = Math.min(
    new Date(payment.checkout_expires_at).getTime(),
    new Date(payment.created_at).getTime() + 15 * 60_000,
  );
  const open = deadline > Date.now() && ["CREATING", "PENDING"].includes(payment.status);
  return {
    checkout_expires_at: new Date(deadline).toISOString(),
    qr: open ? payment.qr : null,
  };
}

export async function publicCheckout(token: string) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new NotFoundException();
  const { rows: [payment] } = await db.query(
    `SELECT p.order_id,p.amount,p.currency,p.status,p.qr,p.description,
            p.created_at,p.checkout_expires_at,a.name AS app_name
     FROM payments p JOIN apps a ON a.id=p.app_id WHERE p.checkout_token=$1`,
    [token],
  );
  if (!payment) throw new NotFoundException();
  const { order_id, amount, currency, status, description, app_name } = payment;
  return { order_id, amount, currency, status, description, app_name, ...checkoutDisplay(payment) };
}

export function checkout(payment: Record<string, any>) {
  const { checkout_token, dispatch_pending, callback_check_id, ...record } = payment;
  return {
    ...record,
    ...checkoutDisplay(payment),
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
  if (payment.dispatch_pending) {
    const [cancelled] = await applyObservations([{
      id: payment.id, status: "CANCELLED", qr: null, dispatch_pending: true,
    }]);
    if (cancelled) return cancelled;
    // Dispatch or expiry won the race. Only cancel a still-open payment.
    const current = await find(id, appId);
    if (!["CREATING", "PENDING"].includes(current.status)) return current;
  }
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

type PaymentRef = {
  id: string; amount: string; dispatch_pending?: boolean; callback_check_id?: string | null;
};
type Payment = PaymentRef & {
  app_id: string; status: string; order_id: string; currency: string;
  [field: string]: unknown;
};
export async function reconcile(id: string, appId?: string) {
  const payment = await find(id, appId);
  return payment.dispatch_pending ? payment : reconcileKnown(payment);
}

export async function reconcileCallback(id: string) {
  // Persist the check BEFORE calling the provider. A terminated process or
  // failed lookup leaves work even for an old SUCCESS that may be refunded.
  const { rows: [payment] } = await db.query<PaymentRef>(
    `WITH queued AS (
       UPDATE payments SET callback_check_id=gen_random_uuid(),check_lease_until=NULL,
         next_check_at=now()+interval '30 seconds'
       WHERE id=$1 AND NOT dispatch_pending RETURNING id,amount,callback_check_id
     ), logged AS (
       INSERT INTO payment_events(id,payment_id,kind)
       SELECT gen_random_uuid(),id,'callback.verified' FROM queued
     )
     SELECT * FROM queued`, [uuid(id)],
  );
  if (!payment) throw new NotFoundException("Payment not found");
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
    await db.query(
      "UPDATE payments SET last_error=$2 WHERE id=$1 AND callback_check_id IS NOT DISTINCT FROM $3::uuid",
      [payment.id, message, payment.callback_check_id],
    );
    await event(payment.id, "reconciliation.failed", { message });
    throw error;
  }
}

async function lookup(payment: PaymentRef) {
  const result = await upstream(() =>
    provider().get({ orderId: providerReference(payment.id), nonce: Date.now().toString() }),
  );
  return { id: payment.id, ...validateProviderPayment(payment, result), callback_check_id: payment.callback_check_id };
}

type Observation = {
  id: string; status: string; qr: string | null;
  callback_check_id?: string | null; dispatch_pending?: boolean; lease?: string;
};

// Own the claim and both completion paths together. Keep the lease as text
// throughout the round trip so PostgreSQL microseconds survive JS conversion.
export async function reconcileDuePayments() {
  const { rows: payments } = await db.query<PaymentRef & { lease: string }>(
    `UPDATE payments SET check_lease_until=now()+interval '90 seconds' WHERE id IN (
       SELECT id FROM payments WHERE next_check_at<=now()
         AND (check_lease_until IS NULL OR check_lease_until<now())
         AND (callback_check_id IS NOT NULL OR (status IN ('CREATING','PENDING')
              AND (dispatch_pending OR created_at>now()-interval '7 days')))
       ORDER BY next_check_at LIMIT 5 FOR UPDATE SKIP LOCKED
     ) RETURNING id,amount,dispatch_pending,callback_check_id,check_lease_until::text AS lease`,
  );
  // Never call pay from a worker. Unclaimed reservations past the grace
  // period can safely fail locally. Dispatched requests get lookup only.
  const results = await Promise.allSettled(payments.map(p => p.dispatch_pending
    ? { id: p.id, status: "FAILED", qr: null, dispatch_pending: true }
    : lookup(p)));
  const observations: Observation[] = [];
  const failures: {id: string; message: string; lease: string; callback_check_id?: string | null}[] = [];
  results.forEach((result, i) => {
    const { id, lease, callback_check_id } = payments[i];
    if (result.status === "fulfilled") observations.push({ ...result.value, lease });
    else failures.push({ id, lease, callback_check_id, message: failureMessage(result.reason) });
  });
  if (observations.length) await applyObservations(observations);
  if (failures.length) {
    await db.query(`
      WITH failed AS (
        UPDATE payments p SET check_attempts=check_attempts+1,
          last_error='Provider reconciliation failed; inspect merchant portal',last_checked_at=now(),
          next_check_at=now()+make_interval(secs=>LEAST(3600,30*power(2,LEAST(check_attempts,7)))::int),
          check_lease_until=NULL
        FROM jsonb_to_recordset($1) f(id uuid,message text,callback_check_id uuid,lease timestamptz)
        WHERE p.id=f.id AND p.check_lease_until=f.lease
          AND p.callback_check_id IS NOT DISTINCT FROM f.callback_check_id
          AND (p.status IN ('CREATING','PENDING') OR p.callback_check_id IS NOT NULL)
        RETURNING p.id,f.message
      )
      INSERT INTO payment_events(id,payment_id,kind,data)
      SELECT gen_random_uuid(),id,'reconciliation.failed',jsonb_build_object('message',message) FROM failed
    `, [JSON.stringify(failures)]);
  }
}

async function applyObservations(observations: Observation[]) {
  const byId = new Map(observations.map(result => [result.id, result]));
  return transaction(async (client) => {
    // Callbacks may have settled any payment during the network lookup. Lock
    // in a consistent order and re-evaluate transitions against current state.
    const { rows: current } = await client.query<Payment & { lease: string | null }>(
      `SELECT id,app_id,status,dispatch_pending,check_lease_until::text AS lease
       FROM payments WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [[...byId.keys()]],
    );
    if (current.length !== byId.size) throw new NotFoundException("Payment not found");
    // A local failure/cancellation is valid only while nobody has claimed
    // dispatch. The same payment lock guards the claim in createPayment.
    const updates = current.filter(payment => {
      const result = byId.get(payment.id)!;
      if (result.lease && result.lease !== payment.lease) return false;
      return !result.dispatch_pending || (payment.dispatch_pending && payment.status === "CREATING");
    }).map(payment => {
      const result = byId.get(payment.id)!;
      const accepted = validTransition(payment.status, result.status);
      return { ...result, accepted, previous: payment.status, appId: payment.app_id };
    });
    const { rows } = await client.query<Payment>(`
      UPDATE payments p SET
        last_checked_at=now(),check_lease_until=NULL,
        dispatch_pending=false,
        -- An older lookup completing after a second callback must not
        -- acknowledge or delay that callback's outstanding check.
        callback_check_id=CASE WHEN p.callback_check_id=u.callback_check_id THEN NULL ELSE p.callback_check_id END,
        status=CASE WHEN u.accepted THEN u.status ELSE p.status END,
        qr=CASE WHEN u.accepted THEN COALESCE(u.qr,p.qr) ELSE p.qr END,
        updated_at=CASE WHEN u.accepted THEN now() ELSE p.updated_at END,
        check_attempts=CASE WHEN u.accepted THEN 0 ELSE p.check_attempts END,
        next_check_at=CASE WHEN p.callback_check_id IS NOT NULL AND p.callback_check_id IS DISTINCT FROM u.callback_check_id
          THEN p.next_check_at ELSE now()+CASE WHEN u.accepted THEN interval '60 seconds' ELSE interval '1 hour' END END,
        last_error=CASE WHEN u.dispatch_pending AND u.status='FAILED' THEN 'Payment creation stopped before provider dispatch'
          WHEN u.accepted OR u.status='PENDING' THEN NULL
          ELSE 'Provider reported a conflicting terminal state; review merchant portal' END
      FROM jsonb_to_recordset($1) u(id uuid,status text,qr text,accepted boolean,callback_check_id uuid,dispatch_pending boolean)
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
    return rows;
  });
}
