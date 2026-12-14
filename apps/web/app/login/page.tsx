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
  const transactions = (await searchParams).view === "transactions";
  let active = false;
  try {
    active = await authenticated((await cookies()).get(sessionCookie)?.value);
  } catch {}
  if (active) redirect(dashboardPath(transactions));
  const environment = environmentForHost((await headers()).get("host"));
  return <Login environment={environment} transactions={transactions} />;
}
