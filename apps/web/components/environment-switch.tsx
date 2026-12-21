import React from "react";
import { dashboardPath, gateways, type AppScope, type Environment } from "../lib/workspace";

// Each link resolves this app in the destination's own database. The home
// workspace stays fixed even when the user changes environments repeatedly.
export function EnvironmentSwitch({
  current, name, scope, transactions = false, fromList = false,
}: {
  current: Environment;
  name: string;
  scope: AppScope;
  transactions?: boolean;
  fromList?: boolean;
}) {
  return (
    <nav className="environment-switch" aria-label={`Environment for ${name}`}>
      {(["live", "sandbox"] as const).map((mode) => {
        const { label, host } = gateways[mode];
        const active = mode === current;
        const color = mode === "live" ? "green" : "yellow";
        return active && !fromList ? (
          <span key={mode} aria-current="page" className={color}>
            <i />{label}
          </span>
        ) : (
          <a key={mode} className={active ? color : undefined}
            href={`https://${host}${dashboardPath(transactions, !transactions, scope)}`}
            referrerPolicy="no-referrer"
            title={`View ${name} in ${label}`}
          >
            {active && <i />}{label}
          </a>
        );
      })}
    </nav>
  );
}
