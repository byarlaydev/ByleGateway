import type { ComponentProps } from "react";
import { ArrowUpRight, Code, Copy } from "@phosphor-icons/react";
import { gatewayApiOrigin, integrationGuide, integrationPrompt } from "../lib/integration-prompt";
import { McpSetup } from "./mcp-setup";
import { McpApps } from "./mcp-apps";

export default function Integration(props: ComponentProps<typeof McpApps>) {
  const { origin: gatewayOrigin, copy } = props;
  const apiOrigin = gatewayOrigin && gatewayApiOrigin(gatewayOrigin);
  const prompt = gatewayOrigin && integrationPrompt(gatewayOrigin);
  const code = `// Set GATEWAY_URL=${apiOrigin} on your server
const response = await fetch(
  process.env.GATEWAY_URL + '/v1/payments',
  {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.GATEWAY_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      orderId: 'order-1049',
      amount: 25000,
      currency: 'MMK'
    })
  }
);
if (!response.ok) throw new Error('Payment request failed');
const payment = await response.json();`;
  return (
    <section className="integration-grid">
      <McpSetup origin={gatewayOrigin} copy={copy} />
      <McpApps {...props} />
      <div className="panel guide agent-prompt">
        <div className="card-heading">
          <div>
            <h2>AI integration prompt</h2>
          </div>
          <button
            className="secondary"
            disabled={!gatewayOrigin}
            onClick={() => copy(prompt)}
          >
            <Copy size={14} /> Copy integration prompt
          </button>
        </div>
        <p>
          Paste this prompt into your connected coding agent. It uses Byle’s MCP tools to
          implement MMQR checkout and test signed webhooks with sample data.
        </p>
        <details>
          <summary>Preview prompt</summary>
          <textarea
            aria-label="AI agent integration prompt"
            readOnly
            rows={16}
            value={prompt}
          />
        </details>
        <p className="mcp-example">
          Using an agent without MCP?{" "}
          <button
            className="text-link"
            disabled={!gatewayOrigin}
            onClick={() => copy(integrationGuide(gatewayOrigin))}
          >
            Copy standalone guide
          </button>
        </p>
      </div>
      <div className="panel guide">
        <span className="step">Step 1</span>
        <h2>Store your API key</h2>
        <p>
          Add an application, copy its secret key, and keep it in your app’s server
          environment. Never put it in browser code.
        </p>
        <span className="step">Step 2</span>
        <h2>Create a payment</h2>
        <p>
          Send an integer MMK amount and your unique order ID. The response includes a
          hosted checkout URL and an EMVCo QR string. Send your customer to checkout_url or
          render the QR in your own app.
        </p>
        <span className="step">Step 3</span>
        <h2>Confirm payment</h2>
        <p>
          Read <code>GET /v1/payments/:id</code> from your server. Fulfill only when status
          is <code>SUCCESS</code> and the amount matches your order. Use{" "}
          <code>POST /v1/payments/:id/refresh</code> to reconcile delayed callbacks.
        </p>
        <a
          className="text-link"
          href="https://docs.myanmyanpay.com/sdk-node/"
          target="_blank"
          rel="noreferrer"
        >
          MyanMyanPay documentation <ArrowUpRight size={16} />
        </a>
      </div>
      <div className="panel code-panel">
        <div className="card-heading">
          <span>
            <Code size={17} /> Server-side JavaScript
          </span>
          <button className="secondary" onClick={() => copy(code)}>
            <Copy size={14} />
            Copy
          </button>
        </div>
        <pre>
          <code>{code}</code>
        </pre>
        <div className="code-note">
          Full setup, API reference, failure recovery, and examples are included in{" "}
          <code>docs/INTEGRATION.md</code>.
        </div>
      </div>
    </section>
  );
}
