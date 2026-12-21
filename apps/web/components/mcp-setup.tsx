import { Tab, TabGroup, TabList, TabPanel, TabPanels } from "@headlessui/react";
import { Copy } from "@phosphor-icons/react";

export function McpSetup({ origin, copy }: { origin: string; copy: (text: string) => void }) {
  const endpoint = `${origin}/mcp`;
  const options = [
    {
      name: "Server URL",
      hint: "Add a Streamable HTTP server named byle-gateway in your agent’s MCP settings.",
      value: endpoint,
      action: "Copy URL",
    },
    {
      name: "Codex",
      hint: "Run this command in your terminal, then start a new Codex session.",
      value: `codex mcp add byle-gateway --url ${endpoint}`,
      action: "Copy command",
    },
    {
      name: "Claude Code",
      hint: "Run this command from your project folder, then open Claude Code.",
      value: `claude mcp add --transport http byle-gateway ${endpoint}`,
      action: "Copy command",
    },
  ];

  return (
    <section className="panel mcp-setup" aria-labelledby="mcp-heading">
      <div className="card-heading">
        <h2 id="mcp-heading">MCP server for coding agents</h2>
        <span className="badge neutral">Public · Read only</span>
      </div>
      <p>
        Your agent can read Byle’s API guide and sample webhook events without a login or API key.
        The server can’t access your payments.
      </p>
      <McpConnection origin={origin} copy={copy} label="MCP setup method" options={options} />
      <p className="mcp-example">
        Once connected, copy the integration prompt below or run <code>byle_integrate_mmqr</code> in
        your agent.
      </p>
    </section>
  );
}

export function McpConnection({
  origin, copy, label, options,
}: {
  origin: string;
  copy: (text: string) => void;
  label: string;
  options: { name: string; hint: string; value: string; action: string }[];
}) {
  return (
    <TabGroup>
      <TabList className="mcp-tabs" aria-label={label}>
        {options.map(({ name }) => (
          <Tab key={name}>{name}</Tab>
        ))}
      </TabList>
      <TabPanels>
        {options.map(({ name, hint, value, action }) => (
          <TabPanel key={name}>
            <p>{hint}</p>
            <div className="mcp-snippet">
              <code>{origin && value}</code>
              <button className="secondary" disabled={!origin} onClick={() => copy(value)}>
                <Copy size={14} aria-hidden /> {action}
              </button>
            </div>
          </TabPanel>
        ))}
      </TabPanels>
    </TabGroup>
  );
}
