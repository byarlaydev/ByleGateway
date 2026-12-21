import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { authenticated, sessionCookie } from "../lib/auth";
import { ssoWorkspace } from "../lib/sso";
import { parseDashboardTarget, type DashboardQuery } from "../lib/workspace";
import Dashboard from "../components/dashboard";
export const dynamic = "force-dynamic";
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<DashboardQuery>;
}) {
  const target = parseDashboardTarget(await searchParams);
  if (!target) notFound();
  const { view, scope, search } = target;
  const token = (await cookies()).get(sessionCookie())?.value;
  const sandbox = ssoWorkspace() === "sandbox";
  if (!(await authenticated(token))) {
    const entry = sandbox ? "/sso/start" : "/login";
    redirect(entry + search);
  }
  const page = view === "transactions" ? "Transactions" : view === "keys" ? "API keys" : "Overview";
  return <Dashboard now={Date.now()} initialPage={page} initialScope={scope} delegated={sandbox} />;
}
