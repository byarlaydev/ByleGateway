import React from "react";
import { dashboardPath, gateways, type Environment } from "../lib/workspace";

export function EnvironmentSwitch({
  current,
  transactions,
}: {
  current: Environment;
  transactions: boolean;
}) {
  return (
    <nav className="environment-switch" aria-label="Gateway environment">
      {(["live", "sandbox"] as const).map((mode) => {
        const { label, host } = gateways[mode];
        return mode === current ? (
          <span key={mode} aria-current="page" className={mode === "live" ? "green" : "yellow"}>
            <i />
            {label}
          </span>
        ) : (
          <a
            key={mode}
            href={`https://${host}${dashboardPath(transactions)}`}
            referrerPolicy="no-referrer"
            title={`Open the ${label} dashboard`}
          >
            {label}
          </a>
        );
      })}
    </nav>
  );
}
