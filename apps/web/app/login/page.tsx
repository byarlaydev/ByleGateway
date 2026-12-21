import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { authenticated, sessionCookie } from "../../lib/auth";
import { dashboardPath, environmentForHost } from "../../lib/workspace";
import Login from "../../components/login";
export const dynamic = "force-dynamic";
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string | string[] }>;
}) {
  const { view } = await searchParams;
  const transactions = view === "transactions";
  const keys = view === "keys";
  let active = false;
  try {
    active = await authenticated((await cookies()).get(sessionCookie)?.value);
  } catch {}
  if (active) redirect(dashboardPath(transactions, keys));
  const environment = environmentForHost((await headers()).get("host"));
  return <Login environment={environment} transactions={transactions} keys={keys} />;
}
