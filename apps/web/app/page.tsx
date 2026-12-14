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
  const transactions = (await searchParams).view === "transactions";
  const token = (await cookies()).get(sessionCookie)?.value;
  if (!(await authenticated(token))) redirect(transactions ? "/login?view=transactions" : "/login");
  return <Dashboard now={Date.now()} initialPage={transactions ? "Transactions" : "Overview"} />;
}
