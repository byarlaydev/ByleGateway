import { Brand } from "../../components/brand";
import { liveOrigin, sandboxOrigin } from "../../lib/sso";

export default async function SignInError({
  searchParams,
}: {
  searchParams: Promise<{ mfa?: string }>;
}) {
  const mfa = (await searchParams).mfa === "required";
  return (
    <main className="centered">
      <section className="panel state-card">
        <Brand />
        <h1>{mfa ? "Enable two-factor authentication" : "Sandbox sign-in interrupted"}</h1>
        <p>{mfa
          ? "Open Settings in Live and enable two-factor authentication before switching to Sandbox."
          : "Your sign-in may have expired. Open Sandbox again in this browser to try again."}</p>
        <a className="primary" href={mfa ? liveOrigin : sandboxOrigin}>{mfa ? "Open Live" : "Try again"}</a>
      </section>
    </main>
  );
}
