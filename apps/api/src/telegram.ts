import { BadRequestException, ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { auditLog } from "./audit";
import { db, transaction } from "./db";
import { providerMode } from "./provider";
import { isBotToken, isChatId, sendTelegram } from "./telegram-transport";
import { seal, unseal } from "./webhooks";

const labels: Record<string, string> = {
  SUCCESS: "Payment received",
  REFUNDED: "Payment refunded",
  FAILED: "Payment failed",
  EXPIRED: "Payment expired",
  CANCELLED: "Payment cancelled",
};
const allStatuses = Object.keys(labels);
const changed = "Telegram settings changed. Reload and try again.";
const live = () => providerMode() === "live";
const clean = (value: unknown) => typeof value === "string" ? value.trim() : "";

export async function telegramSettings() {
  const { rows: [settings] } = await db.query(`
    SELECT version,enabled,token_sealed IS NOT NULL AS configured,COALESCE(chat_id,'') AS "chatId",statuses,
      (SELECT count(*)::int FROM telegram_deliveries WHERE settings_version=s.version AND state='PENDING') AS pending,
      (SELECT max(delivered_at) FROM telegram_deliveries WHERE settings_version=s.version) AS "deliveredAt",
      (SELECT last_error FROM telegram_deliveries WHERE settings_version=s.version
         AND state IN ('FAILED','PENDING') AND last_error IS NOT NULL ORDER BY next_attempt_at DESC LIMIT 1) AS issue
    FROM telegram_settings s WHERE id=1`);
  return { ...settings, live: live() };
}

export async function saveTelegram(body: Record<string, unknown>, disconnect = false) {
  if (!live()) throw new ConflictException("Telegram alerts require the live gateway.");
  if (!Number.isSafeInteger(body?.version)) throw new BadRequestException(changed);
  const token = clean(body.token), chat = clean(body.chatId);
  const statuses = disconnect ? allStatuses : body.statuses;
  if (!Array.isArray(statuses) || statuses.length < 1 || statuses.length > allStatuses.length ||
      statuses.some(status => !allStatuses.includes(status)) || new Set(statuses).size !== statuses.length)
    throw new BadRequestException("Select one or more payment statuses.");
  if (!disconnect) {
    if (typeof body.enabled !== "boolean" || !isChatId(chat))
      throw new BadRequestException("Check the Telegram chat ID and notification settings.");
    if ((body.token !== undefined && typeof body.token !== "string") || (token && !isBotToken(token)))
      throw new BadRequestException("Enter a valid Telegram bot token.");
  }
  await transaction(async (client) => {
    const { rows: [old] } = await client.query("SELECT * FROM telegram_settings WHERE id=1 FOR UPDATE");
    if (old.version !== body.version) throw new ConflictException(changed);
    if (!disconnect && !token && !old.token_sealed) throw new BadRequestException("Enter a Telegram bot token.");
    const enabled = !disconnect && body.enabled === true;
    const sealed = disconnect ? null : token ? seal(token) : old.token_sealed;
    await client.query(`UPDATE telegram_settings SET version=version+1,enabled=$1,chat_id=$2,
        token_sealed=$3,statuses=$4,
        retry_at=CASE WHEN token_sealed=$3 THEN retry_at ELSE NULL END WHERE id=1`,
      [enabled, disconnect ? null : chat, sealed, statuses]);
    // Never send an old payment to a replacement recipient. A paused queue
    // stays cancelled even if the same bot is subsequently reconnected.
    const keep = enabled && old.chat_id === chat && !token;
    await client.query(`UPDATE telegram_deliveries d SET
        settings_version=$1, state=CASE WHEN $2 AND e.data->>'to'=ANY($3::text[]) THEN 'PENDING' ELSE 'CANCELLED' END
      FROM payment_events e WHERE e.id=d.event_id AND d.state='PENDING' AND d.settings_version=$4`,
      [old.version + 1, keep, statuses, old.version]);
    await auditLog(disconnect ? "telegram.disconnected" : "telegram.configured", { enabled, statuses }, client);
  });
  return telegramSettings();
}

function readToken(value: string) {
  try { return unseal(value); }
  catch { throw new ServiceUnavailableException("Save the Telegram bot token again."); }
}

// Telegram throttles both the test button and the queue. Scope the hold
// to the bot that received it, including across edits to its filters.
async function holdTelegram(sealed: string, seconds?: number) {
  if (!seconds) return;
  await db.query(`UPDATE telegram_settings SET retry_at=GREATEST(retry_at,now()+make_interval(secs=>$1))
    WHERE id=1 AND token_sealed=$2`, [seconds, sealed]);
}

export async function testTelegram(version: unknown, send = sendTelegram) {
  if (!live() || !Number.isSafeInteger(version)) throw new ConflictException(changed);
  const { rows: [settings] } = await db.query(`
    UPDATE telegram_settings SET last_test_at=now() WHERE id=1 AND version=$1 AND token_sealed IS NOT NULL
      AND (last_test_at IS NULL OR last_test_at<now()-interval '15 seconds')
      AND (retry_at IS NULL OR retry_at<=now()) RETURNING token_sealed,chat_id`, [version]);
  if (!settings) throw new ConflictException("Check the saved settings and wait before testing again.");
  const result = await send(readToken(settings.token_sealed), settings.chat_id,
    "Byle Gateway · Test message\nTelegram is connected. No payment was made.");
  if (!result.ok) await holdTelegram(settings.token_sealed, result.retryAfter);
  await auditLog("telegram.test", { delivered: result.ok });
  if (!result.ok) throw new ServiceUnavailableException(result.reason);
  return { delivered: true };
}

// Run inside the same transaction as a verified payment transition. No chat
// credentials, checkout tokens or provider payloads go into the outbox.
export async function queueTelegram(
  client: Pick<typeof db, "query">,
  changes: {id: string; status: string}[],
) {
  if (!live()) return;
  await client.query(`INSERT INTO telegram_deliveries(event_id,settings_version)
    SELECT e.id,s.version FROM telegram_settings s
    CROSS JOIN unnest($1::uuid[],$2::text[]) e(id,status)
    WHERE s.id=1 AND s.enabled AND e.status=ANY(s.statuses)
    FOR SHARE OF s ON CONFLICT(event_id) DO NOTHING`,
    [changes.map(e => e.id), changes.map(e => e.status)]);
}

export function telegramMessage(row: { app: string; order_id: string; amount: string; status: string; created_at: Date }) {
  const name = row.app.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, " ").trim().slice(0, 100);
  const when = new Date(row.created_at).toLocaleString("en-GB", {
    timeZone: "Asia/Yangon", dateStyle: "medium", timeStyle: "short",
  });
  return [
    "Byle Gateway · " + labels[row.status],
    Number(row.amount).toLocaleString("en-US") + " MMK",
    "App: " + name, "Order: " + row.order_id, when + " MMT",
  ].join("\n");
}

export async function deliverTelegram(send = sendTelegram) {
  if (!live()) return;
  const lease = randomUUID();
  const { rows: [job] } = await db.query(`
    WITH due AS (
      SELECT d.event_id,s.chat_id,s.token_sealed,e.data->>'to' AS status,e.created_at,
             p.order_id,p.amount,a.name AS app
      FROM telegram_deliveries d
      JOIN telegram_settings s ON s.id=1 AND s.enabled AND s.version=d.settings_version
      JOIN payment_events e ON e.id=d.event_id
      JOIN payments p ON p.id=e.payment_id JOIN apps a ON a.id=p.app_id
      WHERE d.state='PENDING' AND d.next_attempt_at<=now()
        AND (s.retry_at IS NULL OR s.retry_at<=now()) AND (d.lease_until IS NULL OR d.lease_until<now())
        AND e.kind='payment.status_changed' AND e.data->>'to'=ANY(s.statuses)
      ORDER BY d.next_attempt_at,e.created_at LIMIT 1 FOR UPDATE OF d SKIP LOCKED
    )
    UPDATE telegram_deliveries d SET lease_id=$1,lease_until=now()+interval '60 seconds'
    FROM due WHERE d.event_id=due.event_id RETURNING due.*,d.attempts`, [lease]);
  if (!job) return;
  let result;
  try {
    result = await send(readToken(job.token_sealed), job.chat_id, telegramMessage(job));
  } catch {
    result = { ok: false, retryable: true, reason: "Unable to send the Telegram alert." } as const;
  }
  const next = result.ok ? "DELIVERED" : result.retryable && job.attempts < 7 ? "PENDING" : "FAILED";
  const backoff = !result.ok && "retryAfter" in result ? result.retryAfter : undefined;
  await holdTelegram(job.token_sealed, backoff);
  await db.query(`UPDATE telegram_deliveries SET state=$3,attempts=attempts+1,last_error=$4,
    delivered_at=CASE WHEN $3='DELIVERED' THEN now() ELSE NULL END,
    next_attempt_at=now()+make_interval(secs=>$5),lease_id=NULL,lease_until=NULL
    WHERE event_id=$1 AND lease_id=$2 AND state='PENDING'`,
    [job.event_id, lease, next, result.ok ? null : result.reason, backoff ?? Math.min(3600,30*2**job.attempts)]);
}
