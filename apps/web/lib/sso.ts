import { timingSafeEqual } from "node:crypto";
import { gateways, type Environment } from "./workspace";

// Pair only the two Byle deployments. Neither the peer nor the role comes
// from browser headers, user input or the merchant's payment configuration.
export function ssoWorkspace(): Environment | null {
  const role = process.env.BYLE_SSO_WORKSPACE;
  if (!role && !process.env.BYLE_SSO_SECRET) return null;
  if ((role !== "live" && role !== "sandbox") || !isHex(process.env.BYLE_SSO_SECRET))
    throw new Error("Invalid workspace sign-in configuration.");
  return role;
}

export function isHex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function isSandboxService(authorization: string | null) {
  if (ssoWorkspace() !== "live" || !authorization?.startsWith("Bearer ")) return false;
  const secret = authorization.slice(7);
  return isHex(secret) && timingSafeEqual(Buffer.from(secret), Buffer.from(process.env.BYLE_SSO_SECRET!));
}

export const liveOrigin = "https://" + gateways.live.host;
export const sandboxOrigin = "https://" + gateways.sandbox.host;

export const privateCookie = {
  httpOnly: true, secure: true, sameSite: "strict", path: "/",
} as const;

export async function askLive(
  request: { action: "check" | "revoke"; token: string } |
           { action: "exchange"; code: string; verifier: string },
) {
  if (ssoWorkspace() !== "sandbox") throw new Error("Sandbox only");
  return fetch(liveOrigin + "/sso/session", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + process.env.BYLE_SSO_SECRET,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(request),
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(7000),
  });
}
