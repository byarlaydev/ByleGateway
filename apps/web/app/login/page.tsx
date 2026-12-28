import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { authenticated, sessionCookie } from "../../lib/auth";
import { environmentForHost, liveDashboardTarget, parseDashboardTarget, type DashboardQuery } from "../../lib/workspace";
import { ssoWorkspace } from "../../lib/sso";
import Login from "../../components/login";
export const dynamic = "force-dynamic";
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<DashboardQuery>;
}) {
  const target = parseDashboardTarget(await searchParams);
  if (!target) notFound();
  const host = (await headers()).get("host");
  const canonical = liveDashboardTarget(host, ssoWorkspace(), target);
  if (canonical) redirect(canonical);
  let active = false;
  try {
    active = await authenticated((await cookies()).get(sessionCookie())?.value);
  } catch {}
  if (active) redirect(target.path);
  return <Login environment={environmentForHost(host)} afterLogin={target.path} />;
}
