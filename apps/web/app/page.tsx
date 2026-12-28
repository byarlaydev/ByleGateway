import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { authenticated, sessionCookie } from "../lib/auth";
import { ssoWorkspace } from "../lib/sso";
import { liveDashboardTarget, parseDashboardTarget, type DashboardQuery } from "../lib/workspace";
import Dashboard from "../components/dashboard";
export const dynamic = "force-dynamic";
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<DashboardQuery>;
}) {
  const target = parseDashboardTarget(await searchParams);
  if (!target) notFound();
  const canonical = liveDashboardTarget((await headers()).get("host"), ssoWorkspace(), target);
  if (canonical) redirect(canonical);
  const { view, scope, search } = target;
  const token = (await cookies()).get(sessionCookie())?.value;
  if (!(await authenticated(token))) redirect("/login" + search);
  const page = view === "transactions" ? "Transactions" : view === "keys" ? "API keys" : "Overview";
  return <Dashboard now={Date.now()} initialPage={page} initialScope={scope} />;
}
