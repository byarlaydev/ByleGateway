"use client";
import { useState } from "react";
import { Weave } from "./brand";
import {
  ArrowsLeftRight,
  Clock,
  CheckCircle,
  CaretRight,
  ArrowUpRight,
  ChartLine,
} from "@phosphor-icons/react";
import type { App, Payment } from "./models";

export type Report = {
  summary: { total: string; successful: string; volume: string; pending: string };
  total: number;
  activity: number[];
  mode: string;
  configured: boolean;
  apps: App[];
  payments: Payment[];
};

export function money(value: number | string) {
  return new Intl.NumberFormat("en-US").format(
    typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : Number(value),
  );
}

const fmt = (ms: number, time = false) =>
  new Date(ms).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "Asia/Yangon",
    ...(time ? { hour: "2-digit", minute: "2-digit" } : {}),
  });
const tick = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

// Fine lines echo the printed pattern on Byle receipts, outside the plot.
const engraving = (
  <svg className="graph-engraving" viewBox="0 0 340 100" preserveAspectRatio="none"
    fill="none" stroke="#c7f4ff" strokeOpacity=".25" strokeWidth=".8" aria-hidden="true">
    {Array.from({ length: 31 }, (_, i) => (
      <path key={i} d={`M0 ${10 + i * 2} C110 ${-92 + 6 * i}, 180 ${148 - 6 * i}, 350 ${12 + i * 2.4}`} />
    ))}
  </svg>
);

function ActivityChart({ values, days, end }: { values: number[]; days: number; end: number }) {
  const [selected, select] = useState<number | null>(null);
  const peak = Math.max(...values, 0);
  if (!peak)
    return (
      <div className="chart-empty">
        <Weave />
        <ChartLine />
        <p>No payments collected in this period.</p>
      </div>
    );
  const step = Math.pow(10, Math.floor(Math.log10(peak)));
  const scale = (Math.ceil((peak / step) * 2) * step) / 2;
  // The API returns seven equal, rolling intervals. Do not assume calendar months.
  const duration = (days * 86400000) / values.length;
  const points = values.map((amount, i) => ({
    x: (i * 100) / (values.length - 1),
    y: 100 - (amount * 100) / scale,
    amount,
    start: end - duration * (values.length - i),
    end: end - duration * (values.length - 1 - i),
  }));
  // Horizontal tangents keep the connecting curve inside each pair of samples.
  const path = points
    .map(({ x, y }, i) => {
      if (!i) return `M0 ${y}`;
      const last = points[i - 1],
        mid = (last.x + x) / 2;
      return `C${mid} ${last.y} ${mid} ${y} ${x} ${y}`;
    })
    .join(" ");
  return (
    <div className="activity" role="group" aria-label="Collected MMK by period">
      {[1, 0.75, 0.5, 0.25, 0].map((v) => (
        <div aria-hidden="true" className="chart-line" style={{ top: 100 - v * 100 + "%" }} key={v}>
          <span>{tick.format(scale * v)}</span>
        </div>
      ))}
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="ink" x1="0" x2="0" y1="0" y2="1">
            <stop stopColor="currentColor" stopOpacity=".20" />
            <stop offset="1" stopColor="currentColor" stopOpacity=".015" />
          </linearGradient>
        </defs>
        <path fill="url(#ink)" d={path + " L100 100 L0 100Z"} />
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
          d={path}
        />
      </svg>
      {points.map(({ x, y, start, end, amount }, i) => {
        const label = fmt(start, true) + " – " + fmt(end, true) + " MMT";
        return (
          <div className="marker" key={i} style={{ left: x + "%" }}>
            <span className="axis">{fmt(end)}</span>
            <button
              type="button"
              aria-label={label + ", " + money(amount) + " MMK"}
              style={{ top: y + "%" }}
              onPointerEnter={() => select(i)}
              onPointerLeave={() => select(null)}
              onFocus={() => select(i)}
              onBlur={() => select(null)}
              onClick={() => select(i)}
              onKeyDown={(e) => {
                if (e.key === "Escape") select(null);
              }}
            >
              {selected === i && (
                <span className="chart-tip" role="tooltip">
                  <strong>{money(amount)} MMK</strong>
                  {label}
                </span>
              )}
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function Summary({
  report,
  days,
  end,
  showTransactions,
}: {
  report: Report;
  days: number;
  end: number;
  showTransactions?: (status: string) => void;
}) {
  const { summary } = report;
  const total = Number(summary.total),
    success = Number(summary.successful),
    pending = Number(summary.pending);
  const ratio = total ? (success * 100) / total : 0;
  if (!showTransactions)
    return (
      <dl className="totals panel">
        <div>
          <dt>Collected</dt>
          <dd>{money(summary.volume)} <small>MMK</small></dd>
        </div>
        <div>
          <dt>Transactions</dt>
          <dd>{money(total)}</dd>
        </div>
        <div>
          <dt>Success rate</dt>
          <dd>{total ? ratio.toFixed(1) + "%" : "—"}</dd>
        </div>
        <div>
          <dt>Pending</dt>
          <dd>{money(pending)}</dd>
        </div>
      </dl>
    );
  return (
    <section className="metrics">
      <div className="panel graph-card">
        {engraving}
        <div className="graph-heading">
          <div>
            <h2>Total collected</h2>
            <strong>
              {money(summary.volume)} <small>MMK</small>
            </strong>
          </div>
          <button
            className="icon-button"
            aria-label="View successful payments"
            onClick={() => showTransactions("SUCCESS")}
          >
            <ArrowUpRight />
          </button>
        </div>
        <ActivityChart values={report.activity} days={days} end={end} />
      </div>
      <section className="panel breakdown">
        <h2>Payment breakdown</h2>
        <div className="rate">
          <div
            className="gauge"
            aria-hidden="true"
            style={{ background: `conic-gradient(var(--blue) ${ratio}%,var(--track) 0)` }}
          >
            <CheckCircle weight="fill" />
          </div>
          <div>
            <strong>{total ? ratio.toFixed(1) + "%" : "—"}</strong>
            <span>Success rate</span>
          </div>
        </div>
        <div className="breakdown-list">
          <button onClick={() => showTransactions("All statuses")}>
            <ArrowsLeftRight />
            Transactions<strong>{money(total)}</strong>
            <CaretRight />
          </button>
          <button onClick={() => showTransactions("SUCCESS")}>
            <CheckCircle className="good" />
            Successful<strong>{money(success)}</strong>
            <CaretRight />
          </button>
          <div>
            <Clock className="amber" />
            Pending<strong>{money(pending)}</strong>
          </div>
        </div>
      </section>
    </section>
  );
}
