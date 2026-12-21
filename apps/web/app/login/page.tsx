import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { authenticated, sessionCookie } from "../../lib/auth";
import { environmentForHost, parseDashboardTarget, type DashboardQuery } from "../../lib/workspace";
import { isHex, ssoWorkspace } from "../../lib/sso";
import Login from "../../components/login";
export const dynamic = "force-dynamic";
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<DashboardQuery & { challenge?: string | string[] }>;
}) {
  const params = await searchParams;
  const target = parseDashboardTarget(params);
  if (!target) notFound();
  const { challenge } = params;
  let active = false;
  try {
    active = await authenticated((await cookies()).get(sessionCookie())?.value);
  } catch {}
  const role = ssoWorkspace();
  const environment = environmentForHost((await headers()).get("host"));
  const returning = role === "live" && environment === "live" && isHex(challenge);
  const afterLogin = returning
    ? "/sso/authorize?challenge=" + challenge + target.suffix
    : target.path;
  if (active) redirect(afterLogin);
  if (role === "sandbox") redirect("/sso/start" + target.search);
  return <Login environment={environment} afterLogin={afterLogin} shared={role === "live"} returning={returning} />;
}
