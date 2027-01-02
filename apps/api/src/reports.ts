import { BadRequestException } from "@nestjs/common";
import { db } from "./db";
import { claimable } from "./mcp-apps";
import { webhookClaimable } from "./mcp-webhooks";
import { checkout, uuid } from "./payments";

export function reportFilters(q: Record<string, string>) {
  if ([q.days, q.page, q.limit, q.app, q.search, q.status, q.attention]
    .some(field => field !== undefined && typeof field !== "string"))
    throw new BadRequestException("Use each report filter once");
  const days = Number(q.days || 7),
    page = Number(q.page || 1),
    limit = Number(q.limit || 25);
  if (
    ![7, 30, 365].includes(days) ||
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 100000 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    String(q.search || "").length > 200
  )
    throw new BadRequestException("Invalid report filters");
  const status = q.status || "";
  if (
    status &&
    ![
      "CREATING",
      "PENDING",
      "SUCCESS",
      "FAILED",
      "EXPIRED",
      "CANCELLED",
      "REFUNDED",
    ].includes(status)
  )
    throw new BadRequestException("Invalid status");
  return {
    days,
    page,
    limit,
    app: q.app && q.app !== "all" ? uuid(q.app) : null,
    search: q.search || "",
    status,
    attention: q.attention === "true",
  };
}

type Filters = ReturnType<typeof reportFilters>;

// A payment may have several failed events. Join their distinct IDs once and
// leave the delivery table out of reports that don't request attention.
export function reportSource(f: Filters) {
  const failed = f.attention
    ? `LEFT JOIN (
         SELECT DISTINCT payment_id FROM webhook_deliveries WHERE state='FAILED'
       ) failed ON failed.payment_id=p.id`
    : "";
  const attention = f.attention
    ? `AND (p.last_error IS NOT NULL OR failed.payment_id IS NOT NULL OR
            (p.status IN ('CREATING','PENDING') AND p.created_at<now()-interval '30 minutes'))`
    : "";
  return {
    from: `FROM payments p JOIN apps a ON a.id=p.app_id
           ${failed}
           WHERE p.created_at>=now()-make_interval(days=>$1::int)
             AND ($2::uuid IS NULL OR p.app_id=$2)
             AND ($3='' OR strpos(lower(p.order_id||' '||a.name||' '||p.id::text),lower($3))>0)
             AND ($4='' OR p.status=$4)
             ${attention}`,
    values: [f.days, f.app, f.search, f.status],
  };
}

export async function loadOverview(filters: Filters) {
  const { from, values } = reportSource(filters);
  const [apps, stats, count, payments] = await Promise.all([
    // App counts are lifetime totals, independent of report filters.
    db.query(
      `SELECT id,name,key_prefix,active,created_at,webhook_url,${claimable} AS key_claimable,
              ${webhookClaimable} AS webhook_secret_claimable,
              COALESCE(totals.payment_count,0) AS payment_count
       FROM apps
       LEFT JOIN (SELECT app_id,count(*) AS payment_count FROM payments GROUP BY app_id) totals
         ON totals.app_id=apps.id
       WHERE deleted_at IS NULL ORDER BY created_at DESC`,
    ),
    // The chart and the summary share the same app and date range. Aggregate
    // the seven rolling buckets and the grand total in one pass.
    db.query(
      `SELECT bucket, count(*) AS total,
              count(*) FILTER(WHERE status='SUCCESS') AS successful,
              COALESCE(sum(amount) FILTER(WHERE status='SUCCESS'),0)::text AS volume,
              count(*) FILTER(WHERE status IN ('CREATING','PENDING')) AS pending
       FROM (
         SELECT status,amount,
                LEAST(6,floor(extract(epoch FROM(now()-created_at))/($1::numeric*86400/7)))::int AS bucket
         FROM payments
         WHERE created_at>=now()-make_interval(days=>$1::int) AND ($2::uuid IS NULL OR app_id=$2)
       ) period
       GROUP BY GROUPING SETS ((bucket), ())`,
      [filters.days, filters.app],
    ),
    db.query(`SELECT count(*) AS total ${from}`, values),
    db.query(
      `SELECT p.*,a.name AS app_name ${from}
       ORDER BY p.created_at DESC,p.id DESC LIMIT $5 OFFSET $6`,
      [...values, filters.limit, (filters.page - 1) * filters.limit],
    ),
  ]);
  const { total, successful, volume, pending } = stats.rows.find((row) => row.bucket === null);
  const activity = Array<number>(7).fill(0);
  for (const row of stats.rows) {
    if (row.bucket !== null && row.bucket >= 0) activity[6 - row.bucket] = Number(row.volume);
  }
  return {
    apps: apps.rows,
    payments: payments.rows.map(checkout),
    summary: { total, successful, volume, pending },
    total: Number(count.rows[0].total),
    page: filters.page,
    limit: filters.limit,
    activity,
  };
}
