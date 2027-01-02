import { randomUUID } from "node:crypto";
import { db } from "./db";

export async function auditLog(
  action: string,
  detail: object = {},
  client: Pick<typeof db, "query"> = db,
) {
  await client.query(
    "INSERT INTO admin_audit(id,action,detail) VALUES($1,$2,$3)",
    [randomUUID(), action, JSON.stringify(detail)],
  );
}
export async function recentAudit(limit = 100) {
  const { rows } = await db.query(
    // Redact older entries too, preserving the original audit records.
    `SELECT id,action,CASE action
       WHEN 'app.webhook_updated' THEN detail - 'url'
       WHEN 'payments.exported' THEN detail - 'filters'
       ELSE detail END AS detail,created_at
     FROM admin_audit ORDER BY created_at DESC LIMIT $1`,
    [Math.min(Math.max(Number(limit) || 100, 1), 500)],
  );
  return rows;
}
