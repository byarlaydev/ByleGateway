import { NextRequest, NextResponse } from "next/server";
import {
  authenticated,
  credentialVersion,
  LoginLimiter,
  passwordMatches,
  sessionCookie,
  sessionRequest,
} from "../../../lib/auth";
import { isHex, privateCookie, ssoWorkspace } from "../../../lib/sso";
import { environmentForHost } from "../../../lib/workspace";
import { AppScopeError, resolveApp, scopedQuery, withAppRefs } from "../../../lib/app-scope";
export const runtime = "nodejs";
const limiter = new LoginLimiter();
function sameOrigin(req: NextRequest) {
  try {
    const origin = new URL(req.headers.get("origin") || "");
    return (
      origin.host === req.headers.get("host") &&
      ["http:", "https:"].includes(origin.protocol)
    );
  } catch {
    return false;
  }
}
async function handler(
  req: NextRequest,
  ctx: { params: Promise<{ path: string[] }> },
) {
  const { path } = await ctx.params,
    route = path.join("/"),
    token = req.cookies.get(sessionCookie())?.value;
  const json = (value: unknown, status = 200) =>
    NextResponse.json(value, {
      status,
      headers: { "Cache-Control": "no-store" },
    });
  if (process.env.NODE_ENV === "production" &&
      (environmentForHost(req.headers.get("host")) === "sandbox" || ssoWorkspace() === "sandbox"))
    return json({ message: "This workspace has been retired." }, 410);
  if (req.method !== "GET" && !sameOrigin(req))
    return json({ message: "Invalid origin" }, 403);
  try {
    if (route === "session") {
      if (req.method === "GET")
        return json({ authenticated: await authenticated(token) });
      if (req.method === "DELETE") {
        if (token && /^[a-f0-9]{64}$/.test(token)) {
          const response = await sessionRequest("DELETE", token);
          if (!response.ok)
            return json(
              { message: "Could not revoke the session. Retry sign out." },
              503,
            );
        }
        const response = json({ ok: true });
        response.cookies.set(sessionCookie(), "", {
          ...privateCookie, secure: !!ssoWorkspace() || process.env.NODE_ENV === "production", maxAge: 0,
        });
        return response;
      }
      if (ssoWorkspace() === "sandbox")
        return json({ message: "Use Live to sign in to both workspaces." }, 403);
      credentialVersion();
      const client =
        process.env.TRUST_PROXY === "true"
          ? req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ||
            "unknown"
          : "local";
      if (limiter.blocked(client))
        return json(
          {
            message:
              "Too many sign-in attempts from this address. Try again in a minute.",
          },
          429,
        );
      let password: unknown, code: unknown;
      try {
        ({ password, code } = await req.json());
      } catch {
        return json({ message: "Invalid JSON" }, 400);
      }
      if (!passwordMatches(password)) {
        limiter.failed(client);
        return json({ message: "Incorrect password" }, 401);
      }
      const response = await sessionRequest(
        "POST",
        undefined,
        typeof code === "string" ? code : undefined,
      );
      if (response.status === 401) {
        limiter.failed(client);
        return json({ message: "Invalid verification code" }, 401);
      }
      if (!response.ok)
        return json(
          {
            message: "Sign-in service unavailable. Check the API and database.",
          },
          503,
        );
      const session = await response.json();
      if (session.mfaRequired) return json({ mfaRequired: true });
      limiter.succeeded(client);
      const result = json({ ok: true });
      result.cookies.set(sessionCookie(), session.token, {
        ...privateCookie, secure: !!ssoWorkspace() || process.env.NODE_ENV === "production",
        maxAge: 28800,
      });
      return result;
    }
    if (!(await authenticated(token)))
      return json({ message: "Sign in to your workspace" }, 401);
    if (ssoWorkspace() === "sandbox" && (route === "admin/mfa" || route.startsWith("admin/mfa/")))
      return json({ message: "Manage two-factor authentication in Live." }, 403);
    const deletingApp =
      req.method === "DELETE" && /^admin\/apps\/[a-f0-9-]{36}$/.test(route);
    const webhookHosts = route === "admin/webhook-hosts" &&
      ["GET", "POST", "DELETE"].includes(req.method);
    const telegram = route === "admin/telegram" && ["GET", "POST", "DELETE"].includes(req.method);
    if (!(
      telegram ||
      (route === "admin/telegram/test" && req.method === "POST") ||
      webhookHosts ||
      (route === "admin/mcp-tokens" && ["GET", "POST"].includes(req.method)) ||
      (req.method === "DELETE" && /^admin\/mcp-tokens\/[a-f0-9-]{36}$/.test(route)) ||
      (req.method === "POST" && /^admin\/apps\/[a-f0-9-]{36}\/(claim-key|claim-webhook-secret)$/.test(route)) ||
      deletingApp ||
      route === "admin/overview" ||
      route === "admin/setup" ||
      route === "admin/payments/export" ||
      route === "admin/apps" ||
      route === "admin/audit" ||
      route === "admin/mfa" ||
      route === "admin/mfa/begin" ||
      route === "admin/mfa/enable" ||
      route === "admin/mfa/disable" ||
      route === "admin/mfa/recovery" ||
      /^admin\/apps\/[a-f0-9-]+\/(rotate-key|webhook|key)$/.test(route) ||
      /^admin\/payments\/[a-f0-9-]+\/(events|refresh)$/.test(route) ||
      (req.method === "GET" && /^admin\/payments\/[a-f0-9-]{36}\/current$/.test(route)) ||
      /^admin\/deliveries\/[a-f0-9-]+\/resend$/.test(route)
    ))
      return json({ message: "Not found" }, 404);
    const origin = process.env.API_ORIGIN || "http://127.0.0.1:4000";
    const headers = {
      Authorization: `Bearer ${process.env.OWNER_TOKEN}`,
      "Content-Type": "application/json",
    };
    const paired = ssoWorkspace();
    const host = environmentForHost(req.headers.get("host"));
    const overview = route === "admin/overview";
    const query = req.nextUrl.searchParams;
    const ref = query.get("appRef");
    let search = req.nextUrl.search;
    let appId: string | undefined;
    if (ref !== null) {
      if (!isHex(ref) || query.getAll("appRef").length !== 1 ||
          req.method !== "GET" || (!overview && route !== "admin/payments/export"))
        throw new AppScopeError("invalid", 400);
      if (!paired || paired !== host) throw new AppScopeError("invalid", 403);
      const result = await fetch(origin + "/admin/app-directory", {
        method: "GET", headers, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(5000),
      });
      if (!result.ok) throw new Error("App directory unavailable");
      const directory = await result.json();
      if (directory.mode !== paired) throw new AppScopeError("invalid", 403);
      appId = resolveApp(directory.apps, ref).id;
      search = scopedQuery(query, appId);
    }
    const response = await fetch(
      `${origin}/${route}${search}`,
      {
        method: req.method,
        headers,
        redirect: "error",
        body: req.method === "POST" || deletingApp || ((telegram || webhookHosts) && req.method === "DELETE")
          ? await req.text()
          : undefined,
        cache: "no-store",
        signal: AbortSignal.timeout(20000),
      },
    );
    if (overview && response.ok && paired && paired === host) {
      const report = await response.json();
      if (ref !== null) {
        if (report.mode !== paired) throw new AppScopeError("invalid", 403);
        // Re-check the mapping after the query in case an app was removed,
        // replaced or duplicated while the report was loading.
        const app = resolveApp(report.apps, ref);
        if (app.id !== appId || !report.payments.every((p: { app_id: string }) => p.app_id === appId))
          throw new AppScopeError("invalid", 403);
        return json({ ...report, apps: [{ ...app, appRef: ref }] });
      }
      if (report.mode === paired) report.apps = withAppRefs(report.apps);
      return json(report);
    }
    return new NextResponse(response.body, {
      status: response.status,
      headers: {
        "Content-Type":
          response.headers.get("content-type") || "application/json",
        "Content-Disposition":
          response.headers.get("content-disposition") || "inline",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof AppScopeError)
      return json({ message: error.message, scopeError: error.scopeError }, error.status);
    return json(
      {
        message:
          "Cannot connect to your gateway. Check the API, PostgreSQL, and owner credentials on the server.",
      },
      503,
    );
  }
}
export { handler as GET, handler as POST, handler as DELETE };
