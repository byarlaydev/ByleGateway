import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { authenticated, sessionCookie } from "../../lib/auth";
import { dashboardPath, environmentForHost } from "../../lib/workspace";
import { isHex, ssoWorkspace } from "../../lib/sso";
import Login from "../../components/login";
export const dynamic = "force-dynamic";
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string | string[]; challenge?: string | string[] }>;
}) {
  const { view, challenge } = await searchParams;
  const transactions = view === "transactions";
  const keys = view === "keys";
  let active = false;
  try {
    active = await authenticated((await cookies()).get(sessionCookie())?.value);
  } catch {}
  const role = ssoWorkspace();
  const environment = environmentForHost((await headers()).get("host"));
  const returning = role === "live" && environment === "live" && isHex(challenge);
  const afterLogin = returning
    ? "/sso/authorize?challenge=" + challenge + (transactions || keys ? "&view=" + view : "")
    : dashboardPath(transactions, keys);
  if (active) redirect(afterLogin);
  if (role === "sandbox") redirect("/sso/start" + (transactions || keys ? "?view=" + view : ""));
  return <Login environment={environment} transactions={transactions} keys={keys}
    afterLogin={afterLogin} shared={role === "live"} returning={returning} />;
}
