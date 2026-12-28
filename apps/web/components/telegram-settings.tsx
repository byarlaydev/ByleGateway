"use client";

import { useEffect, useRef, useState } from "react";
import { Button, Field, Input, Label, Switch } from "@headlessui/react";
import { ArrowClockwise, PaperPlaneTilt } from "@phosphor-icons/react";
import { Modal } from "./controls";
import styles from "./telegram-settings.module.css";

type Snapshot = {
  version: number;
  configured: boolean;
  enabled: boolean;
  chatId: string;
  statuses: string[];
  live: boolean;
  pending: number;
  deliveredAt: string | null;
  issue: string | null;
};

const labels: Record<string, string> = {
  SUCCESS: "Successful",
  REFUNDED: "Refunded",
  FAILED: "Failed",
  CANCELLED: "Cancelled",
  EXPIRED: "Expired",
};
const path = "admin/telegram";

function draftFor(data?: Snapshot) {
  return {
    enabled: data?.configured ? data.enabled : true,
    statuses: data?.configured ? data.statuses : Object.keys(labels),
    chatId: data?.chatId || "",
  };
}

export function TelegramSettings({ api }: {
  api: (path: string, method?: string, body?: unknown) => Promise<any>;
}) {
  const [saved, setSaved] = useState<Snapshot | null>(null);
  const [draft, setDraft] = useState(draftFor);
  const token = useRef<HTMLInputElement>(null);
  const [hasToken, setHasToken] = useState(false);
  const [reload, setReload] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  function apply(data: Snapshot) {
    setSaved(data);
    setDraft(draftFor(data));
    if (token.current) token.current.value = "";
    setHasToken(false);
  }

  useEffect(() => {
    let active = true;
    setBusy("load");
    setError("");
    setMessage("");
    api(path).then((data) => {
      if (active) apply(data);
    }).catch(() => {
      if (active) setError("Could not load Telegram settings. Try again.");
    }).finally(() => {
      if (active) setBusy("");
    });
    return () => { active = false; };
  }, [api, reload]);

  const dirty = !!saved && (hasToken || draft.chatId.trim() !== saved.chatId ||
    draft.enabled !== saved.enabled ||
    Object.keys(labels).some((s) => draft.statuses.includes(s) !== saved.statuses.includes(s)));
  const canSave = dirty && (saved?.configured || hasToken) &&
    draft.chatId.trim() && draft.statuses.length > 0;

  async function change(action: "save" | "test" | "disconnect") {
    if (busy || !saved?.live || (action === "save" && !canSave)) return;
    if (action === "test" && (!saved.configured || dirty)) return;
    setBusy(action);
    setError("");
    setMessage("");
    const version = saved.version;
    try {
      if (action === "test") {
        await api(path + "/test", "POST", { version });
        setMessage("Test message sent to the saved chat.");
      } else if (action === "disconnect") {
        apply(await api(path, "DELETE", { version }));
        setMessage("Telegram disconnected.");
        setConfirm(false);
      } else {
        const replacement = token.current?.value.trim();
        apply(await api(path, "POST", {
          version,
          chatId: draft.chatId.trim(),
          enabled: draft.enabled,
          statuses: draft.statuses,
          ...(replacement ? { token: replacement } : {}),
        }));
        setMessage(draft.enabled ? "Telegram notifications saved." : "Telegram notifications paused.");
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not update Telegram settings.";
      if (action === "save" && token.current?.value) {
        token.current.value = "";
        setHasToken(false);
        setError(message + " Re-enter the bot token to try again.");
      } else setError(message);
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="panel" aria-labelledby="telegram-heading">
      <div className={"card-heading " + styles.heading}>
        <div>
          <h2 id="telegram-heading">Telegram notifications</h2>
          <p>Send transaction updates from all live apps to one Telegram chat.</p>
        </div>
        {saved?.configured && (
          <span className={`badge ${saved.enabled ? "green" : "neutral"}`}>
            <i /> {saved.enabled ? "On" : "Paused"}
          </span>
        )}
      </div>
      {!saved && !error && <p role="status">Loading settings…</p>}
      {saved && !saved.live && <p>Connect your live MyanMyanPay account to set up notifications.</p>}
      {saved?.live && (
        <form onSubmit={(e) => { e.preventDefault(); void change("save"); }} onChange={() => {
          setError("");
          setMessage("");
        }}>
          {!saved.configured && (
            <p className={styles.guide}>
              Create a bot with <a href="https://t.me/BotFather" target="_blank" rel="noreferrer">@BotFather</a>.
              {" "}Start a chat with your bot or add it to a group or channel with permission to post.
            </p>
          )}
          <div className={styles.credentials}>
            <Field disabled={!!busy}>
              <Label>Bot token</Label>
              <Input ref={token} type="password" autoComplete="new-password" autoCapitalize="none"
                spellCheck={false} maxLength={81} required={!saved.configured}
                placeholder={saved.configured ? "Leave blank to keep saved token" : "Paste the token from BotFather"}
                onChange={(e) => setHasToken(!!e.target.value.trim())} />
            </Field>
            <Field disabled={!!busy}>
              <Label>Chat ID</Label>
              <Input autoComplete="off" autoCapitalize="none" spellCheck={false}
                maxLength={33} required value={draft.chatId} placeholder="Numeric chat ID or @channel"
                onChange={(e) => setDraft({ ...draft, chatId: e.target.value })} />
            </Field>
          </div>
          <fieldset className={styles.choices} disabled={!!busy}>
            <legend>Transaction updates</legend>
            {Object.entries(labels).map(([status, label]) => (
              <label key={status}>
                <input type="checkbox" checked={draft.statuses.includes(status)} onChange={(e) =>
                  setDraft({ ...draft, statuses: e.target.checked ? [...draft.statuses, status]
                    : draft.statuses.filter((s) => s !== status) })} />
                {label}
              </label>
            ))}
          </fieldset>
          {!draft.statuses.length && <p role="alert">Choose at least one transaction update.</p>}
          <Field className={styles.toggle} disabled={!!busy}>
            <Switch checked={draft.enabled} onChange={(enabled) => {
              setDraft({ ...draft, enabled });
              setMessage("");
              setError("");
            }}><span /></Switch>
            <Label>Enable notifications</Label>
          </Field>
          {saved.configured && (
            <div className={styles.delivery}>
              <span>{saved.deliveredAt ? "Last delivery " + new Date(saved.deliveredAt).toLocaleString("en-GB",
                { timeZone: "Asia/Yangon", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) + " MMT"
                : "No deliveries yet"} · {saved.pending} pending</span>
              <Button type="button" className="text-link" disabled={!!busy || dirty}
                onClick={() => setReload((r) => r + 1)}>
                <ArrowClockwise /> Refresh
              </Button>
              {saved.pending > 0 && (!draft.enabled || hasToken || draft.chatId.trim() !== saved.chatId) && (
                <p>Saving this change cancels pending alerts.</p>
              )}
              {saved.issue && <p role="alert">{saved.issue}</p>}
            </div>
          )}
          <div className={styles.actions}>
            <Button type="submit" className="primary" disabled={!!busy || !canSave}>
              {busy === "save" ? "Saving…" : "Save notifications"}
            </Button>
            {saved.configured && (
              <>
                <Button type="button" className="secondary" disabled={!!busy || dirty}
                  onClick={() => change("test")}>
                  <PaperPlaneTilt /> {busy === "test" ? "Sending…" : "Send test message"}
                </Button>
                <Button type="button" className="text-link danger" disabled={!!busy}
                  onClick={() => { setConfirm(true); setError(""); setMessage(""); }}>
                  Disconnect
                </Button>
              </>
            )}
          </div>
        </form>
      )}
      {message && <p className={"good " + styles.feedback} role="status">{message}</p>}
      {error && !confirm && (
        <div className={"form-error " + styles.feedback} role="alert">
          <p>{error}</p>
          <Button className="secondary" disabled={!!busy} onClick={() => setReload((r) => r + 1)}>
            Reload saved settings
          </Button>
        </div>
      )}
      {confirm && (
        <Modal title="Disconnect Telegram?" locked={!!busy} error={error} onClose={() => setConfirm(false)}>
          <p>This removes the saved bot token and chat ID, cancels pending alerts and stops notifications for all apps.</p>
          <div className="action-row">
            <Button className="secondary" data-autofocus disabled={!!busy} onClick={() => setConfirm(false)}>Cancel</Button>
            <Button className="primary destructive" disabled={!!busy} onClick={() => change("disconnect")}>
              {busy === "disconnect" ? "Disconnecting…" : "Disconnect Telegram"}
            </Button>
          </div>
        </Modal>
      )}
    </section>
  );
}
