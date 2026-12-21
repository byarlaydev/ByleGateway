import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { auditLog } from "./audit";
import { db } from "./db";

// Keep the app ID and name for receipts and transaction reports. Never remove payments.
export async function deleteApp(id: string, name: unknown) {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const {
      rows: [app],
    } = await client.query("SELECT name FROM apps WHERE id=$1 AND deleted_at IS NULL FOR UPDATE", [
      id,
    ]);
    if (!app) throw new NotFoundException("Application not found.");
    if (name !== app.name)
      throw new BadRequestException("Enter the exact application name to confirm deletion.");

    // New payments, webhook creation and resends take a shared lock on this row.
    // Check after taking the lock so we see any work that just committed.
    const {
      rows: [pending],
    } = await client.query(
      `SELECT
        EXISTS(SELECT 1 FROM payments WHERE app_id=$1 AND status IN ('CREATING','PENDING')) AS payments,
        EXISTS(SELECT 1 FROM webhook_deliveries WHERE app_id=$1 AND state='PENDING') AS deliveries`,
      [id],
    );
    if (pending.payments)
      throw new ConflictException(
        "This app has payments in progress. Check Transactions and resolve them before deleting the app.",
      );
    if (pending.deliveries)
      throw new ConflictException(
        "This app has pending webhook deliveries. Wait for delivery or resolve the retries before deleting the app.",
      );

    await client.query(
      `UPDATE apps SET deleted_at=now(), active=false, key_hash='deleted:'||id::text,
        key_prefix='', mcp_sealed_key=NULL, mcp_webhook_claim_until=NULL, webhook_url=NULL, webhook_secret=NULL WHERE id=$1`,
      [id],
    );
    // Historical attempts remain visible, but there is no longer a signing secret to reuse.
    await client.query("UPDATE webhook_deliveries SET secret='' WHERE app_id=$1", [id]);
    await auditLog("app.deleted", { appId: id, name: app.name }, client);
    await client.query("COMMIT");
    return { deleted: true };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
