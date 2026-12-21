"use client";
import { useState } from "react";
import { Field, Input, Label, Button } from "@headlessui/react";
import { Eye, EyeSlash, LockKey, Fingerprint, ArrowLeft, ShieldCheck } from "@phosphor-icons/react";
import { Brand, Weave } from "./brand";
import { EnvironmentSwitch } from "./environment-switch";
import type { Environment } from "../lib/workspace";

export default function Login({
  environment,
  transactions,
  keys,
  afterLogin,
  shared,
  returning,
}: {
  environment: Environment | null;
  transactions: boolean;
  keys: boolean;
  afterLogin: string;
  shared: boolean;
  returning: boolean;
}) {
  const [password, setPassword] = useState(""),
    [code, setCode] = useState(""),
    [visible, setVisible] = useState(false),
    [mfaRequired, setMfaRequired] = useState(false),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password, code: mfaRequired ? code : undefined }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "Sign-in failed");
      if (data.mfaRequired) {
        setVisible(false);
        setMfaRequired(true);
        setBusy(false);
        return;
      }
      window.location.replace(afterLogin);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <main className="login">
      <section className="identity">
        <Brand />
        <Weave />
        <div className="identity-caption">
          <span>MMQR payments</span>
          <span>MyanMyanPay</span>
        </div>
      </section>
      <section className="signin">
        <div className="signin-body">
          <div className="login-heading">
            <div className="login-symbol">{mfaRequired ? <Fingerprint /> : <LockKey />}</div>
            {environment && !returning && <EnvironmentSwitch current={environment} transactions={transactions} keys={keys} />}
          </div>
          <h1>{mfaRequired ? "Verify your sign-in" : "Sign in to your gateway."}</h1>
          <p>
            {mfaRequired
              ? shared ? "Enter your Live authenticator code or an unused Live recovery code."
                : "Enter your 6-digit authenticator code or an unused recovery code."
              : returning ? "Sign in with your Live owner account to continue to Sandbox."
              : shared ? "Sign in once to access Live and Sandbox."
              : environment === "sandbox"
                ? "Sandbox shows test payments only. Choose Live to see real transactions."
                : environment === "live"
                  ? "Access live transactions, API keys and webhooks with your owner password."
                  : "Use your owner password to access payments and API keys."}
          </p>
          <form onSubmit={submit}>
            {mfaRequired ? (
              <Field key="mfa">
                <Label>Authenticator or recovery code</Label>
                <Input
                  required
                  autoFocus
                  autoComplete="one-time-code"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="6-digit code or recovery code"
                  maxLength={100}
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                />
              </Field>
            ) : (
              <Field key="password">
                <Label>Owner password</Label>
                <div className="password-input">
                  <Input
                    autoFocus
                    required
                    type={visible ? "text" : "password"}
                    autoComplete="current-password"
                    maxLength={200}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter your password"
                  />
                  <Button
                    type="button"
                    className="icon-button"
                    aria-label={visible ? "Hide password" : "Show password"}
                    onClick={() => setVisible(!visible)}
                  >
                    {visible ? <EyeSlash /> : <Eye />}
                  </Button>
                </div>
              </Field>
            )}
            {error && (
              <p className="form-error" role="alert">
                {error}
              </p>
            )}
            <Button type="submit" className="primary" disabled={busy}>
              {busy ? "Signing in…" : mfaRequired ? "Verify code" : "Sign in"}
            </Button>
            {mfaRequired && (
              <Button
                className="text-link"
                type="button"
                disabled={busy}
                onClick={() => {
                  setCode("");
                  setPassword("");
                  setError("");
                  setMfaRequired(false);
                }}
              >
                <ArrowLeft />
                Back to password
              </Button>
            )}
          </form>
        </div>
        <div className="login-foot">
          <ShieldCheck size={17} /> Private workspace
        </div>
      </section>
    </main>
  );
}
