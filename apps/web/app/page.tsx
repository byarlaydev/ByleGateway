import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { authenticated, sessionCookie } from "../lib/auth";
import { ssoWorkspace } from "../lib/sso";
import Dashboard from "../components/dashboard";
export const dynamic = "force-dynamic";
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  const { view } = await searchParams;
  const token = (await cookies()).get(sessionCookie())?.value;
  const sandbox = ssoWorkspace() === "sandbox";
  if (!(await authenticated(token))) {
    const entry = sandbox ? "/sso/start" : "/login";
    redirect(view === "transactions" || view === "keys" ? entry + "?view=" + view : entry);
  }
  const page = view === "transactions" ? "Transactions" : view === "keys" ? "API keys" : "Overview";
  return <Dashboard now={Date.now()} initialPage={page} delegated={sandbox} />;
}
