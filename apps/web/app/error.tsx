"use client";
import { Brand } from "../components/brand";
export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main className="centered">
      <section className="panel state-card">
        <Brand />
        <h1>Gateway unavailable</h1>
        <p>We couldn’t load this page. Try again in a moment.</p>
        <button className="primary" onClick={reset}>
          Try again
        </button>
        <a className="text-link" href="/login">
          Return to sign in
        </a>
      </section>
    </main>
  );
}
