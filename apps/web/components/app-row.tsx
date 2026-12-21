"use client";

import { useEffect, useId, useState } from "react";
import {
  Disclosure, DisclosureButton, DisclosurePanel,
  Menu, MenuButton, MenuItem, MenuItems,
} from "@headlessui/react";
import {
  ArrowsClockwise, ArrowUpRight, CaretDown, Copy, DotsThree,
  Key, Prohibit, ShieldCheck, Trash, WebhooksLogo,
} from "@phosphor-icons/react";
import { Modal, Status } from "./controls";
import { EnvironmentSwitch } from "./environment-switch";
import { webhookHostname } from "./webhook-allowlist";
import type { Environment } from "../lib/workspace";
import type { App } from "./models";

export function AppIcon({ name }: { name: string }) {
  const letters = Array.from(name.trim().toLowerCase());
  const tone = letters.reduce((n, letter) => (n * 31 + letter.codePointAt(0)!) % 5, 0);
  return <span aria-hidden="true" className="app-icon" data-tone={tone}>{letters[0]?.toUpperCase()}</span>;
}

type AppRowProps = {
  app: App;
  focused: boolean;
  modeLabel: string;
  environment: Environment | null;
  metadata: string;
  transactionCount: string;
  busy: boolean;
  onOpen: () => void;
  onRevoke: () => void;
  onDelete: () => void;
  onClaim: (kind: "key" | "webhook-secret") => void;
  onAllowlist: (hostname: string) => void;
  onCopy: (value: string) => void;
  onChange: () => Promise<void>;
  onSecret: (key: string) => void;
  api: (path: string, method: string, body?: unknown) => Promise<{ key?: string; secret?: string }>;
};

export function AppRow({
  app, focused, modeLabel, environment, metadata, transactionCount, busy, onOpen, onRevoke,
  onDelete, onClaim, onAllowlist, onCopy, onChange, onSecret, api,
}: AppRowProps) {
  const inputId = useId();
  const savedUrl = app.webhook_url || "";
  const [url, setUrl] = useState(savedUrl);
  const [pending, setPending] = useState<"key" | "rotate" | "save" | "disable" | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const changed = url.trim() !== savedUrl;
  const locked = busy || saving;
  const keyAction = app.active ? "Rotate API key" : "Reactivate with new key";
  const action = pending === "key" ? keyAction : pending === "rotate" ? "Rotate signing secret"
    : pending === "disable" ? "Disable notifications" : savedUrl ? "Change webhook" : "Save webhook";

  useEffect(() => {
    setUrl(savedUrl);
    setPending(null);
    setError("");
  }, [savedUrl, app.active, app.key_prefix]);

  function requestChange(next: NonNullable<typeof pending>) {
    setError("");
    setPending(next);
  }
  async function confirm() {
    if (!pending || locked) return;
    setSaving(true);
    setError("");
    try {
      const path = "admin/apps/" + app.id;
      const result = pending === "key"
        ? await api(path + "/rotate-key", "POST")
        : await api(path + "/webhook", "POST", { url: pending === "disable" ? "" : url.trim() });
      setPending(null);
      const secret = result.key || result.secret;
      if (secret) onSecret(secret);
      await onChange();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const editor = (
    <form className="webhook-editor" onSubmit={(e) => {
      e.preventDefault();
      if (changed && !locked) requestChange(url.trim() ? "save" : "disable");
    }}>
      <div className="webhook-heading">
        <h3><WebhooksLogo /> Webhook</h3>
        <span>{savedUrl ? "Configured" : "Not configured"}</span>
      </div>
      <div>
        <label htmlFor={inputId}>Webhook URL</label>
        <span className="endpoint-input">
          <input
            id={inputId}
            aria-label={"Webhook URL for " + app.name}
            type="url"
            placeholder="https://your-app.com/webhooks/byle"
            maxLength={2048}
            autoCapitalize="none"
            spellCheck={false}
            value={url}
            disabled={locked}
            onChange={(e) => setUrl(e.target.value)}
          />
          {savedUrl && !changed && (
            <button className="icon-button" type="button" title="Copy webhook URL"
              aria-label="Copy webhook URL" onClick={() => onCopy(savedUrl)}><Copy /></button>
          )}
        </span>
      </div>
      <p>Use an allowed HTTPS host. Saving a URL generates a new signing secret.</p>
      <div className="webhook-actions">
        {changed ? (
          <>
            <button className={url.trim() ? "primary" : "secondary danger"} type="submit" disabled={locked}>
              {url.trim() ? "Save webhook" : "Disable notifications"}
            </button>
            <button type="button" className="secondary" disabled={locked} onClick={() => setUrl(savedUrl)}>Reset</button>
          </>
        ) : savedUrl && (
          <button className="secondary" type="button" disabled={locked} onClick={() => requestChange("rotate")}>
            <ArrowsClockwise /> Rotate signing secret
          </button>
        )}
        {!focused && (
          <button className="text-link" type="button" disabled={locked}
            onClick={() => onAllowlist(webhookHostname(url))}>
            <ShieldCheck /> Manage webhook allowlist
          </button>
        )}
        {savedUrl && !changed && (
          <button className="text-link danger" type="button" disabled={locked}
            onClick={() => requestChange("disable")}>Disable notifications</button>
        )}
      </div>
    </form>
  );
  return (
    <section className="app-row" aria-label={app.name}>
      <div className="app-main">
        {focused ? <span className="app-icon"><Key aria-hidden="true" /></span> : <AppIcon name={app.name} />}
        <div className="app-title">
          {focused ? <h2>API key</h2> : (
            <button onClick={onOpen} title="View transactions">{app.name}<ArrowUpRight /></button>
          )}
          <Status status={app.active ? "ACTIVE" : "REVOKED"} />
        </div>
        {!focused && app.appRef && environment && (
          <EnvironmentSwitch fromList name={app.name} current={environment}
            scope={{ ref: app.appRef, home: environment }} />
        )}
        <Menu>
          <MenuButton className="icon-button app-menu" aria-label={"More actions for " + app.name}
            title="More actions" disabled={locked}>
            <DotsThree weight="bold" />
          </MenuButton>
          <MenuItems className="choices app-options" anchor="bottom end" transition>
            <MenuItem>
              <button onClick={() => requestChange("key")}><ArrowsClockwise /> {keyAction}</button>
            </MenuItem>
            {app.active && <MenuItem><button onClick={onRevoke}><Prohibit /> Revoke key</button></MenuItem>}
            <MenuItem><button className="danger" onClick={onDelete}><Trash /> Delete app</button></MenuItem>
          </MenuItems>
        </Menu>
        <div className="app-meta">
          <code>{app.key_prefix}••••••••</code>
          <button onClick={onOpen}>{transactionCount}</button>
          <span>Created {metadata}</span>
        </div>
      </div>
      {app.appRef === null && <p>Use a unique app name to match environments.</p>}
      {app.active && (app.key_claimable || app.webhook_secret_claimable) && (
        <div className="app-claims">
          {app.key_claimable && <button className="primary" disabled={locked} onClick={() => onClaim("key")}>
            <Key /> Reveal key
          </button>}
          {app.webhook_secret_claimable && <button className="primary" disabled={locked} onClick={() => onClaim("webhook-secret")}>
            <ShieldCheck /> Reveal signing secret
          </button>}
        </div>
      )}
      {focused ? editor : (
        <Disclosure as="div" className="app-tools">
          <DisclosureButton>
            <WebhooksLogo /> Webhook <span>{webhookHostname(savedUrl) || "Not configured"}</span><CaretDown />
          </DisclosureButton>
          <DisclosurePanel>{editor}</DisclosurePanel>
        </Disclosure>
      )}
      {pending && (
        <Modal title={action + "?"} error={error} locked={locked} onClose={() => setPending(null)}>
          <p>
            <strong>{app.name}</strong> in <strong>{modeLabel}</strong>.{" "}
            {pending === "key"
              ? (app.active ? "The current key will stop working immediately. Update your app with the new key."
                : "This will restore API access and generate a new key.")
              : pending === "disable"
                ? "Future notifications will stop. Queued deliveries keep their original destination and secret."
                : "Save the new signing secret in your app. Queued deliveries keep their original destination and secret."}
          </p>
          {pending === "save" && <code className="endpoint-preview">{url.trim()}</code>}
          <div className="action-row">
            <button className="secondary" disabled={locked} data-autofocus onClick={() => setPending(null)}>Cancel</button>
            <button className={"primary" + (pending === "disable" ? " destructive" : "")}
              disabled={locked} onClick={confirm}>{saving ? "Saving…" : action}</button>
          </div>
        </Modal>
      )}
    </section>
  );
}
