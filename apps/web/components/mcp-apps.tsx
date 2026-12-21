import { useEffect, useState } from "react";
import { Key, LockSimple } from "@phosphor-icons/react";
import { Modal } from "./controls";
import { McpConnection } from "./mcp-setup";

type Token = {
  id: string;
  prefix: string;
  webhooks: boolean;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
};

const path = "admin/mcp-tokens";
const date = (value: string) =>
  new Date(value).toLocaleString("en-GB", {
    day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Yangon",
  });

export function McpApps({
  origin, environment, copy, api, onToken,
}: {
  origin: string;
  environment: string;
  copy: (text: string) => void;
  api: {
    (path: string): Promise<{ tokens: Token[] }>;
    (path: string, method: "POST", body: { webhooks: boolean }): Promise<{ token: string; expires_at: string }>;
    (path: string, method: "DELETE"): Promise<{ revoked: boolean }>;
  };
  onToken: (token: string, expiresAt: string) => void;
}) {
  const [tokens, setTokens] = useState<Token[] | null>(null);
  const [revoking, setRevoking] = useState<Token | null>(null);
  const [busy, setBusy] = useState(false);
  const [webhooks, setWebhooks] = useState(false);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  const endpoint = origin + "/mcp/apps";

  useEffect(() => {
    let current = true;
    api(path)
      .then((data) => {
        if (current) setTokens(data.tokens);
      })
      .catch((err) => {
        if (current) setError(err.message);
      });
    return () => { current = false; };
  }, [api, reload]);

  function refresh() {
    setTokens(null);
    setError("");
    setReload((value) => value + 1);
  }

  async function changeToken() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      if (revoking) {
        await api(path + "/" + revoking.id, "DELETE");
        setRevoking(null);
      } else {
        const { token, expires_at } = await api(path, "POST", { webhooks });
        setWebhooks(false);
        onToken(token, expires_at);
      }
      refresh();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel mcp-setup" aria-labelledby="mcp-apps-heading">
      <div className="card-heading">
        <h2 id="mcp-apps-heading">Create apps with MCP</h2>
        <span className="badge neutral"><LockSimple size={14} /> Private · {environment}</span>
      </div>
      <p>
        Give your agent a 30-day token to create apps and API keys. The agent can’t read secrets
        or access payments.
      </p>
      <label className="ack mcp-permission">
        <input
          type="checkbox"
          aria-describedby="mcp-webhook-access"
          checked={webhooks}
          disabled={busy}
          onChange={(e) => setWebhooks(e.target.checked)}
        />
        Allow webhook setup
      </label>
      <p id="mcp-webhook-access">
        The agent can add hostnames to the allowlist for all apps in {environment}. It can set the
        first webhook only for apps it creates with this token. It can’t replace an existing webhook.
      </p>
      <div className="mcp-token-actions">
        <button className="primary" disabled={busy || !tokens} onClick={changeToken}>
          <Key /> {busy && !revoking ? "Creating…" : "Create MCP token"}
        </button>
        <small>Up to 20 new apps{webhooks && " and 20 new hostnames"} per token in 24 hours.</small>
      </div>
      {error && !revoking && (
        <div role="alert">
          {error} <button className="text-link" onClick={refresh}>Refresh tokens</button>
        </div>
      )}
      {!tokens && !error && <p role="status">Loading tokens…</p>}
      {tokens && tokens.length > 0 && (
        <ul className="mcp-tokens" aria-label="Active MCP tokens">
          {tokens.map((item) => (
            <li key={item.id}>
              <div>
                <div className="mcp-token-scope">
                  <code>{item.prefix}••••</code>
                  <span className="badge neutral">{item.webhooks ? "Apps + webhooks" : "Apps only"}</span>
                </div>
                <p>
                  Created {date(item.created_at)} · Expires {date(item.expires_at)} ·{" "}
                  {item.last_used_at ? "Last used " + date(item.last_used_at) : "Never used"} · MMT
                </p>
              </div>
              <button
                className="secondary danger"
                disabled={busy}
                onClick={() => {
                  setError("");
                  setRevoking(item);
                }}
              >
                Revoke token
              </button>
            </li>
          ))}
        </ul>
      )}
      <McpConnection
        origin={origin}
        copy={copy}
        label="Private MCP setup method"
        options={[
          {
            name: "Codex",
            hint: "Set BYLE_MCP_TOKEN in the environment that launches Codex. Run this command and restart Codex.",
            value: `codex mcp add byle-apps --url ${endpoint} --bearer-token-env-var BYLE_MCP_TOKEN`,
            action: "Copy command",
          },
          {
            name: "Server URL",
            hint: "Connect byle-apps over Streamable HTTP. Set the MCP token as a bearer token in your client’s secure settings.",
            value: endpoint,
            action: "Copy URL",
          },
        ]}
      />
      <p className="mcp-example">
        Ask your agent to run <code>byle_create_application</code> with the app name and environment.
        With webhook access, it can then run <code>byle_add_webhook_host</code> and{" "}
        <code>byle_configure_webhook</code>.
      </p>
      <p className="mcp-example">
        In <a className="text-link" href="/?view=keys">API keys</a>, select <strong>Reveal key</strong> and,
        if configured, <strong>Reveal signing secret</strong>. You can reveal each secret once within
        one hour of its creation. After that, rotate it under <strong>Keys &amp; webhooks</strong> if needed.
      </p>
      {revoking && (
        <Modal
          title="Revoke MCP token?"
          error={error}
          locked={busy}
          onClose={() => {
            setError("");
            setRevoking(null);
          }}
        >
          <p>
            Agents using <code>{revoking.prefix}••••</code> will lose access immediately.
            Existing apps, API keys and webhook settings will stay in place.
          </p>
          <div className="action-row">
            <button
              className="secondary"
              disabled={busy}
              data-autofocus
              onClick={() => {
                setError("");
                setRevoking(null);
              }}
            >
              Cancel
            </button>
            <button className="primary destructive" disabled={busy} onClick={changeToken}>
              {busy ? "Revoking…" : "Revoke token"}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}
