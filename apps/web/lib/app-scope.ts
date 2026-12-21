import { createHmac } from "node:crypto";
import { isHex } from "./sso";

type App = { id: string; name: string };
type ScopeError = "invalid" | "missing" | "ambiguous";

export class AppScopeError extends Error {
  constructor(readonly scopeError: ScopeError, readonly status: number) {
    super({
      invalid: "This app link is invalid for this workspace.",
      missing: "No matching app was found in this environment.",
      ambiguous: "More than one app has this name in this environment.",
    }[scopeError]);
  }
}

// A reference is a selector, never an authorization credential. Both web
// servers derive it locally, without exchanging database IDs or app names.
function reference(app: App) {
  const secret = process.env.BYLE_SSO_SECRET;
  if (!isHex(secret) || !app.name.trim()) throw new AppScopeError("invalid", 403);
  return createHmac("sha256", Buffer.from(secret, "hex"))
    .update("byle:app-view:v1\0")
    .update(app.name.trim().toLowerCase())
    .digest("hex");
}

export function withAppRefs<T extends App>(apps: T[]) {
  const refs = apps.map(reference);
  const seen = new Set<string>(), duplicates = new Set<string>();
  for (const ref of refs) {
    if (seen.has(ref)) duplicates.add(ref);
    seen.add(ref);
  }
  return apps.map((app, i) => ({ ...app, appRef: duplicates.has(refs[i]) ? null : refs[i] }));
}

export function resolveApp<T extends App>(apps: T[], ref: string) {
  const matches = apps.filter(app => reference(app) === ref);
  if (!matches.length) throw new AppScopeError("missing", 404);
  if (matches.length > 1) throw new AppScopeError("ambiguous", 409);
  const app = matches[0];
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(app.id))
    throw new AppScopeError("invalid", 403);
  return app;
}

export function scopedQuery(query: URLSearchParams, id: string) {
  // Build fresh with the native ID first. Neither a caller-supplied app
  // filter nor duplicate / extra query parameters can broaden the report.
  const filters = new URLSearchParams({ app: id });
  for (const key of ["days", "page", "limit", "search", "status", "attention"]) {
    const value = query.get(key);
    if (value !== null) filters.set(key, value);
  }
  return "?" + filters.toString();
}
