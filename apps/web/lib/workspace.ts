// Environment links carry only a view and an opaque application reference.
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

export type AppScope = { ref: string; home: Environment };
export type DashboardQuery = {
  view?: string | string[];
  appRef?: string | string[];
  home?: string | string[];
};

export function dashboardPath(transactions: boolean, keys = false, scope?: AppScope) {
  const view = transactions ? "transactions" : keys ? "keys" : undefined;
  if (!scope) return view ? "/?view=" + view : "/";
  if (!view || !validRef(scope.ref) || !validHome(scope.home)) throw new Error("Invalid application link");
  return "/?view=" + view + "&appRef=" + scope.ref + "&home=" + scope.home;
}

function validRef(ref: unknown): ref is string {
  return typeof ref === "string" && /^[a-f0-9]{64}$/.test(ref);
}

function validHome(home: unknown): home is Environment {
  return home === "live" || home === "sandbox";
}

// Rebuild the path from an allowlist at each redirect. A broken app link must
// never silently become an all-apps report. Reject duplicate scoped parameters.
export function parseDashboardTarget(query: DashboardQuery | URLSearchParams) {
  function get(key: keyof DashboardQuery) {
    if (!(query instanceof URLSearchParams)) return query[key];
    const values = query.getAll(key);
    return values.length > 1 ? values : values[0];
  }
  const value = get("view");
  const view = value === "transactions" || value === "keys" ? value : undefined;
  const ref = get("appRef"), home = get("home");
  let scope: AppScope | undefined;
  if (ref !== undefined || home !== undefined) {
    if (!view || !validRef(ref) || !validHome(home)) return null;
    scope = { ref, home };
  }
  const path = dashboardPath(view === "transactions", view === "keys", scope);
  const search = path.slice(1);
  return { view, scope, path, search, suffix: search.replace(/^\?/, "&") };
}

export const historyDays = "365";
export function defaultRange(page: string) {
  return page === "Transactions" ? historyDays : "30";
}

// A retired dashboard is a navigation entry only. Never carry its app,
// payment, sign-in or search parameters into a live workspace.
export function liveDashboardTarget(
  host: string | null,
  workspace: Environment | null,
  target: NonNullable<ReturnType<typeof parseDashboardTarget>>,
) {
  if (environmentForHost(host) !== "sandbox" && workspace !== "sandbox" &&
      target.scope?.home !== "sandbox") return null;
  return "https://" + gateways.live.host +
    (target.scope ? "/" : dashboardPath(target.view === "transactions", target.view === "keys"));
}

// Only generated documentation uses this mapping. Never forward a payment,
// token, app key or checkout URL from an old workspace to the live service.
export function integrationWebOrigin(gatewayUrl: string) {
  const { origin, host } = new URL(gatewayUrl);
  if (host === gateways.live.host || host === "gateway.byle.me" || host === "payment.byle.me")
    return "https://" + gateways.live.host;
  return origin;
}

// Byle's VPS splits the dashboard/checkout origin from the server-to-server API.
// A single-origin deployment (e.g. Railway) serves both at the same address.
export function gatewayApiOrigin(gatewayUrl: string) {
  const origin = integrationWebOrigin(gatewayUrl);
  if (origin === "https://" + gateways.live.host) return gateways.live.api;
  if (origin === "http://127.0.0.1:3000" || origin === "http://localhost:3000")
    return "http://127.0.0.1:4000";
  return origin;
}
