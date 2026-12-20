"use client";
import { useEffect, useState } from "react";
import { Button, Field, Input, Label } from "@headlessui/react";
import { CheckCircle, Globe, LockSimple, Plus, Trash } from "@phosphor-icons/react";
import { Modal } from "./controls";
import type { App } from "./models";

type Host = { hostname: string; source: "environment" | "dashboard" };

export function webhookHostname(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port && !url.hash
      ? url.hostname
      : "";
  } catch {
    return "";
  }
}

export function WebhookAllowlist({
  apps, environment, suggested, onClose, api,
}: {
  apps: App[];
  environment: string;
  suggested: string;
  onClose: () => void;
  api: (path: string, method?: string, body?: unknown) => Promise<{ hosts: Host[] }>;
}) {
  const [hosts, setHosts] = useState<Host[] | null>(null);
  const [input, setInput] = useState("");
  const [remove, setRemove] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [reload, setReload] = useState(0);
  const path = "admin/webhook-hosts";

  useEffect(() => {
    let current = true;
    api(path).then(({ hosts }) => {
      if (!current) return;
      setHosts(hosts);
      if (suggested && !hosts.some((host) => host.hostname === suggested)) setInput(suggested);
    }).catch((err) => {
      if (current) setError(err.message);
    });
    return () => { current = false; };
  }, [api, reload, suggested]);

  function usedBy(hostname: string) {
    return apps.filter((app) => webhookHostname(app.webhook_url || "") === hostname)
      .map((app) => app.name).join(", ");
  }
  function confirmRemoval(hostname: string) {
    setMessage("");
    setError("");
    setRemove(hostname);
  }
  async function change() {
    const hostname = remove || input.trim().toLowerCase();
    if (!hostname || busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const result = await api(path, remove ? "DELETE" : "POST", { hostname });
      setHosts(result.hosts);
      setMessage(remove ? `Removed ${hostname}.` : `Allowed ${hostname}.`);
      if (!remove) setInput("");
      setRemove("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const currentApps = remove && usedBy(remove);
  return (
    <Modal title={remove ? "Remove hostname?" : "Webhook allowlist"} onClose={onClose} locked={busy}>
      {remove ? (
        <>
          <p>
            Removing <strong>{remove}</strong> blocks future deliveries and queued retries to this
            host for every app in {environment}. Saved URLs and signing secrets stay in place.
          </p>
          {currentApps && <p><strong>Apps currently using this hostname</strong><br />{currentApps}</p>}
          {error && <p role="alert">{error}</p>}
          <div className="action-row host-removal">
            <Button className="secondary" disabled={busy} data-autofocus onClick={() => confirmRemoval("")}>
              Cancel
            </Button>
            <Button className="primary destructive" disabled={busy} onClick={change}>
              {busy ? "Removing…" : "Remove hostname"}
            </Button>
          </div>
        </>
      ) : (
        <div className="host-manager">
          <p>
            All apps in {environment} can send webhooks to these hosts.
            Enter the hostname only, without https:// or a path.
          </p>
          {hosts && (
            <form onSubmit={(e) => { e.preventDefault(); void change(); }}>
              <Field>
                <Label>Hostname</Label>
                <div className="host-entry">
                  <Input
                    data-autofocus
                    autoCapitalize="none"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="hooks.example.com"
                    required
                    maxLength={253}
                    disabled={busy}
                    value={input}
                    onChange={(e) => {
                      setError("");
                      setMessage("");
                      setInput(e.target.value);
                    }}
                  />
                  <Button type="submit" className="primary" disabled={busy || !input.trim()}>
                    <Plus /> {busy ? "Checking…" : "Add hostname"}
                  </Button>
                </div>
              </Field>
            </form>
          )}
          {error && <p role="alert">{error}</p>}
          {message && <div className="host-feedback good" role="status"><CheckCircle size={17} />{message}</div>}
          {!hosts ? (
            error ? (
              <Button className="secondary" onClick={() => { setError(""); setReload(reload + 1); }}>
                Retry
              </Button>
            ) : <p role="status">Loading hostnames…</p>
          ) : hosts.length === 0 ? (
            <p>No hostnames allowed yet.</p>
          ) : (
            <ul aria-label="Allowed hostnames">
              {hosts.map(({ hostname, source }) => {
                const names = usedBy(hostname);
                return (
                  <li key={hostname}>
                    <Globe />
                    <div>
                      <strong>{hostname}</strong>
                      {names && <p>Used by {names}</p>}
                      {source === "environment" && <p className="host-source"><LockSimple size={14} /> Server managed</p>}
                    </div>
                    {source === "dashboard" && (
                      <Button
                        className="icon-button danger"
                        aria-label={`Remove ${hostname}`}
                        title="Remove hostname"
                        disabled={busy}
                        onClick={() => confirmRemoval(hostname)}
                      >
                        <Trash />
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <Button className="secondary" disabled={busy} onClick={onClose}>Done</Button>
        </div>
      )}
    </Modal>
  );
}
