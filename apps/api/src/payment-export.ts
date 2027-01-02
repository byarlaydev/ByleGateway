import type { Response } from "express";
import { once } from "node:events";
import { auditLog } from "./audit";
import { transaction } from "./db";
import { reportFilters, reportSource } from "./reports";

type ExportRow = {
  order_id: string;
  name: string;
  amount: string;
  currency: string;
  status: string;
  created_at: Date;
};

function cell(value: string) {
  return '"' + value.replace(/^\s*[=+@-]/, "'$&").replaceAll('"', '""') + '"';
}

function line(row: ExportRow) {
  return [row.order_id, row.name, row.amount, row.currency, row.status, row.created_at.toISOString()]
    .map(cell).join(",") + "\n";
}

export async function exportPayments(query: Record<string, string>, res: Response) {
  const filters = reportFilters(query);
  const { from, values } = reportSource(filters);
  const { days, app, status, attention } = filters;
  // Log the validated scope only. Searches can contain private order references.
  await auditLog("payments.exported", { days, app, status, attention, searched: !!filters.search });
  const close = new AbortController();
  const stop = () => close.abort();
  res.once("close", stop);
  try {
    await transaction(async (client) => {
      await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query(
        `DECLARE payment_export NO SCROLL CURSOR FOR
         SELECT p.order_id,a.name,p.amount,p.currency,p.status,p.created_at
         ${from} ORDER BY p.created_at DESC,p.id DESC`, values,
      );
      if (res.destroyed) return;
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="byle-transactions.csv"');
      res.write("Order,Application,Amount,Currency,Status,Created\n");
      // One snapshot and one bounded batch at a time. Release the cursor on
      // disconnect, including while waiting for a slow client to drain.
      while (!res.destroyed) {
        const { rows } = await client.query<ExportRow>("FETCH FORWARD 1000 FROM payment_export");
        if (res.destroyed || !rows.length) break;
        if (!res.write(rows.map(line).join("")))
          await once(res, "drain", { signal: close.signal });
      }
    });
    if (!res.destroyed) res.end();
  } catch (error) {
    if (!res.headersSent && !res.destroyed) throw error;
    res.destroy();
  } finally {
    res.off("close", stop);
  }
}
