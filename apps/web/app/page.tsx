import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { authenticated, sessionCookie } from "../lib/auth";
import Dashboard from "../components/dashboard";
export const dynamic = "force-dynamic";
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  const { view } = await searchParams;
  const token = (await cookies()).get(sessionCookie)?.value;
  if (!(await authenticated(token)))
    redirect(view === "transactions" || view === "keys" ? "/login?view=" + view : "/login");
  const page = view === "transactions" ? "Transactions" : view === "keys" ? "API keys" : "Overview";
  return <Dashboard now={Date.now()} initialPage={page} />;
}
