"use client";
import { useEffect, useState } from "react";
import {
  CaretDown,
  CheckCircle,
  Clock,
  LockKey,
  WarningCircle,
  ArrowCounterClockwise,
} from "@phosphor-icons/react";
import { Brand, Weave } from "./brand";
import PaymentQr from "./payment-qr";
import { checkoutRemaining, checkoutRetryAt, checkoutWindowSeconds } from "../lib/checkout-window";
type Payment = {
  order_id: string;
  amount: string;
  currency: string;
  status: string;
  qr: string | null;
  description: string;
  checkout_expires_at: string;
  app_name: string;
  mode: string;
};
export default function Checkout({ token }: { token: string }) {
  const [payment, setPayment] = useState<Payment | null>(null),
    [error, setError] = useState(""),
    [attempt, retry] = useState(0),
    [lastChecked, setLastChecked] = useState(0),
    [retryAt, setRetryAt] = useState(0),
    [now, setNow] = useState(0),
    [verified, setVerified] = useState(false);
  useEffect(() => {
    let stopped = false;
    let terminal = false;
    let loading = false;
    let nextPoll = 0;
    let failures = 0;
    const controller = new AbortController();
    const cacheKey = "byle-checkout-" + token;
    if (!attempt)
      try {
        const cached = JSON.parse(sessionStorage.getItem(cacheKey) || "null");
        if (cached?.currency === "MMK" && typeof cached.checkout_expires_at === "string") {
          setPayment(cached);
          setNow(Date.now());
        }
      } catch {}
    const load = async () => {
      if (loading || stopped || Date.now() < nextPoll) return;
      loading = true;
      try {
        const res = await fetch(`/api/checkout/${encodeURIComponent(token)}`, {
          cache: "no-store",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
        });
        if (stopped) return;
        const until = checkoutRetryAt(res.status, res.headers.get("Retry-After"), Date.now());
        if (until) {
          nextPoll = until;
          setRetryAt(until);
          throw new Error("Checkout is temporarily busy. This page will retry automatically.");
        }
        const data = await res.json();
        if (stopped) return;
        if (!res.ok) {
          if (res.status === 404) {
            setPayment(null);
            setVerified(false);
            sessionStorage.removeItem(cacheKey);
          }
          throw new Error(data.message || "Checkout is unavailable");
        }
        if (data.currency !== "MMK") throw new Error("This checkout requires an MMK payment.");
        if (!stopped) {
          failures = 0;
          setRetryAt(0);
          setPayment(data);
          setLastChecked(Date.now());
          setVerified(true);
          try {
            sessionStorage.setItem(cacheKey, JSON.stringify(data));
          } catch {}
          setError("");
          setNow(Date.now());
          terminal = !["PENDING", "CREATING"].includes(data.status);
        }
      } catch (e) {
        if (!stopped) {
          const now = Date.now();
          terminal = false;
          nextPoll = Math.max(nextPoll, now + Math.min(60_000, 5000 * 2 ** failures++));
          setNow(now);
          setVerified(false);
          setError((e as Error).message);
        }
      } finally {
        loading = false;
      }
    };
    const resume = () => {
      if (document.visibilityState === "visible") {
        setNow(Date.now());
        void load();
      }
    };
    document.addEventListener("visibilitychange", resume);
    void load();
    const timer = setInterval(() => {
      if (!terminal && document.visibilityState === "visible") void load();
    }, 5000);
    return () => {
      stopped = true;
      controller.abort();
      document.removeEventListener("visibilitychange", resume);
      clearInterval(timer);
    };
  }, [token, attempt]);
  const current = verified ? payment : null;
  const retrySeconds = Math.max(0, Math.ceil((retryAt - now) / 1000));
  const paid = current?.status === "SUCCESS";
  const waiting = current && ["PENDING", "CREATING"].includes(current.status);
  const ended = waiting && checkoutRemaining(current.checkout_expires_at, now) === 0;
  // PaymentQr owns the visible countdown. Wake the receipt only for expiry
  // or while the retry button is counting down, including when there is no QR.
  const expiresAt = waiting ? Date.parse(current.checkout_expires_at) : 0;
  useEffect(() => {
    const next = retryAt > now ? Math.min(retryAt, now + 1000) : expiresAt;
    if (!(next > now)) return;
    const delay = Math.min(next - Date.now(), checkoutWindowSeconds * 1000);
    const clock = setTimeout(() => setNow(Date.now()), Math.max(0, delay));
    return () => clearTimeout(clock);
  }, [expiresAt, retryAt, now]);
  const sandbox = current?.mode === "sandbox";
  const title = paid
    ? "Payment received"
    : ended
      ? "Checkout window ended"
      : waiting
        ? current.qr
          ? "Scan to pay"
          : "Preparing payment QR"
        : current?.status === "REFUNDED"
          ? "Payment refunded"
          : current
            ? "Payment closed"
            : error
              ? "Checkout unavailable"
              : payment
                ? "Checking your saved payment"
                : "Preparing your checkout";
  const hasQR = Boolean(waiting && !ended && current?.qr);
  return (
    <main className="checkout">
      <div className="checkout-head">
        <Brand />
        <span>
          <LockKey size={16} />
          Secure checkout
        </span>
      </div>
      <article className={"receipt" + (!current ? " receipt-loading" : "")}>
        {current && (
          <section className="receipt-stub">
            <Weave />
            <div className="merchant">
              {current.app_name}
              {sandbox && <span className="badge yellow">Sandbox</span>}
            </div>
            <div className="receipt-value">
              <strong>{new Intl.NumberFormat("en-US").format(Number(current.amount))}</strong> MMK
            </div>
            <div className="stub-summary">
              {current.description && <p>{current.description}</p>}
              <span>Order ID</span>
              <strong>{current.order_id}</strong>
            </div>
          </section>
        )}
        <section className="receipt-body">
          {!hasQR &&
            (paid ? (
              <CheckCircle className="receipt-symbol good" weight="duotone" />
            ) : ended ? (
              <Clock weight="duotone" className="receipt-symbol" />
            ) : error || (current && !waiting) ? (
              <WarningCircle className="receipt-symbol" weight="duotone" />
            ) : (
              <span className="spinner" />
            ))}
          <h1 role="status">{title}</h1>
          {error && (
            <div role="alert" className="form-error">
              <p>
                {payment
                  ? "Payment status could not be updated. Wait for confirmation before paying again."
                  : error}
              </p>
              <button
                type="button"
                className="secondary"
                disabled={retrySeconds > 0}
                onClick={() => {
                  setError("");
                  retry((n) => n + 1);
                }}
              >
                <ArrowCounterClockwise />
                {retrySeconds ? `Retry in ${retrySeconds}s` : "Retry connection"}
              </button>
            </div>
          )}
          {current && (
            <>
              {waiting &&
                !ended &&
                (current.qr ? (
                  <>
                    <p>
                      {sandbox
                        ? "Test payment only. Use the MyanMyanPay dashboard simulator. Do not scan with a live banking app."
                        : "Use a supported banking or wallet app."}
                    </p>
                    <PaymentQr
                      value={current.qr}
                      expiresAt={current.checkout_expires_at}
                      orderId={current.order_id}
                    />
                  </>
                ) : (
                  <p>Waiting for the payment service. This page updates automatically.</p>
                ))}
              {paid && <p>Your payment is confirmed. You can return to {current.app_name}.</p>}
              {ended && (
                <p>
                  If you already paid, keep this page open for confirmation. Contact{" "}
                  {current.app_name} before starting another payment.
                </p>
              )}
              {!waiting && !paid && (
                <p>
                  This payment has been marked {current.status.toLowerCase()}. Contact{" "}
                  {current.app_name} if you need help.
                </p>
              )}
              <details className="mobile-order">
                <summary>
                  Order details <CaretDown />
                </summary>
                <div>
                  {current.description && <p>{current.description}</p>}Order ID{" "}
                  <strong>{current.order_id}</strong>
                </div>
              </details>
              {waiting && lastChecked > 0 && (
                <p className="sync-time">
                  Last checked {new Date(lastChecked).toLocaleTimeString("en-GB")}
                </p>
              )}
            </>
          )}
        </section>
      </article>
      <p className="privacy">
        Keep this link private. MyanMyanPay confirms your payment automatically.
      </p>
    </main>
  );
}
