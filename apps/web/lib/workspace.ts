// The public dashboards have separate authentication, app keys and payment records.
export const gateways = {
  live: { label: "Live", host: "live-gateway.byle.me", api: "https://live-payment.byle.me" },
  sandbox: { label: "Sandbox", host: "gateway.byle.me", api: "https://payment.byle.me" },
} as const;

export type Environment = keyof typeof gateways;

export function environmentForHost(host: string | null): Environment | null {
  if (host === gateways.live.host) return "live";
  if (host === gateways.sandbox.host) return "sandbox";
  return null;
}

// Only carry the public view name through login and environment changes.
export function dashboardPath(transactions: boolean, keys = false) {
  return transactions ? "/?view=transactions" : keys ? "/?view=keys" : "/";
}

export const historyDays = "365";
export function defaultRange(page: string) {
  return page === "Transactions" ? historyDays : "30";
}
