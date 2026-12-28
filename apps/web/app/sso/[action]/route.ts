import { createHash, randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { credentialVersion, sessionCookie } from "../../../lib/auth";
import { askLive, isHex, isSandboxService, liveOrigin, privateCookie, sandboxOrigin, ssoWorkspace } from "../../../lib/sso";
import { environmentForHost, parseDashboardTarget } from "../../../lib/workspace";

export const runtime = "nodejs";
const flowCookie = "__Host-byle_flow";
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
const go = (url: string) => NextResponse.redirect(url, { status: 303, headers });
const deny = (status = 404) => new Response(null, { status, headers });
type Context = { params: Promise<{ action: string }> };

function sessionApi(action: "issue" | "exchange" | "check" | "revoke", body: object, parent?: string) {
  return fetch((process.env.API_ORIGIN || "http://127.0.0.1:4000") + "/admin/sessions/sandbox/" + action, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + process.env.OWNER_TOKEN,
      "X-Credential-Version": credentialVersion(),
      "X-Owner-Session": parent || "",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
}

// Browser redirects use fixed origins and two allowlisted views. The challenge
// binds a one-time code to the browser that started the Sandbox visit.
export async function GET(req: NextRequest, ctx: Context) {
  if (process.env.NODE_ENV === "production") return deny(410);
  const workspace = ssoWorkspace();
  if (!workspace || environmentForHost(req.headers.get("host")) !== workspace || req.method !== "GET")
    return deny();
  const { action } = await ctx.params;
  const params = req.nextUrl.searchParams;
  const target = parseDashboardTarget(params);
  if (!target) return deny(400);
  const { path, suffix } = target;
  const failed = () => go((workspace === "live" ? liveOrigin : sandboxOrigin) + "/sign-in-error");
  try {
    if (workspace === "sandbox" && action === "start") {
      const verifier = randomBytes(32).toString("hex");
      const challenge = createHash("sha256").update(verifier).digest("hex");
      const response = go(liveOrigin + "/sso/authorize?challenge=" + challenge + suffix);
      response.cookies.set(flowCookie, verifier, { ...privateCookie, maxAge: 600 });
      return response;
    }
    if (workspace === "live" && action === "authorize") {
      const challenge = params.get("challenge");
      if (!isHex(challenge)) return deny(400);
      const parent = req.cookies.get(sessionCookie())?.value;
      const login = () => go(liveOrigin + "/login?challenge=" + challenge + suffix);
      if (!isHex(parent)) return login();
      const result = await sessionApi("issue", { challenge }, parent);
      if (result.status === 401) return login();
      if (result.status === 403) return go(liveOrigin + "/sign-in-error?mfa=required");
      if (!result.ok) return failed();
      const { code } = await result.json();
      if (!isHex(code)) return failed();
      return go(sandboxOrigin + "/sso/complete?code=" + code + suffix);
    }
    if (workspace === "sandbox" && action === "complete") {
      const verifier = req.cookies.get(flowCookie)?.value;
      const code = params.get("code");
      if (!isHex(verifier) || !isHex(code)) return failed();
      const result = await askLive({ action: "exchange", code, verifier });
      if (!result.ok) return failed();
      const { token, maxAge } = await result.json();
      if (!isHex(token) || !Number.isSafeInteger(maxAge) || maxAge < 1 || maxAge > 28800) return failed();
      const response = go(sandboxOrigin + path);
      response.cookies.set(flowCookie, "", { ...privateCookie, maxAge: 0 });
      response.cookies.set(sessionCookie(), token, { ...privateCookie, maxAge });
      return response;
    }
    return deny();
  } catch {
    return failed();
  }
}

// Only the Sandbox server can exchange, check or revoke a delegated session.
// It can never issue a grant or use a child token for access to Live.
export async function POST(req: NextRequest, ctx: Context) {
  if (process.env.NODE_ENV === "production") return deny(410);
  if ((await ctx.params).action !== "session" || environmentForHost(req.headers.get("host")) !== "live" ||
      ssoWorkspace() !== "live") return deny();
  if (req.headers.has("origin") || !isSandboxService(req.headers.get("authorization"))) return deny(401);
  let request;
  try {
    request = await req.json();
  } catch {
    return deny(400);
  }
  try {
    const { action, code, verifier, token } = request || {};
    let result: Response;
    if (action === "exchange" && isHex(code) && isHex(verifier))
      result = await sessionApi("exchange", { code, verifier });
    else if ((action === "check" || action === "revoke") && isHex(token))
      result = await sessionApi(action, { token });
    else return deny(400);
    if (!result.ok) return deny(result.status === 401 ? 401 : 503);
    const data = await result.json();
    if (action === "exchange" && isHex(data.token) && Number.isSafeInteger(data.maxAge))
      return NextResponse.json({ token: data.token, maxAge: data.maxAge }, { headers });
    if (action === "check" && data.authenticated === true)
      return NextResponse.json({ authenticated: true }, { headers });
    if (action === "revoke" && data.revoked === true)
      return NextResponse.json({ revoked: true }, { headers });
    return deny(503);
  } catch {
    return deny(503);
  }
}
