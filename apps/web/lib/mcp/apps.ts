import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Environment } from "../workspace";

const requestFields = {
  environment: z.enum(["sandbox", "live"]).describe("Must match the connected workspace."),
  idempotencyKey: z.string().regex(/^[a-zA-Z0-9_.-]{8,100}$/)
    .describe("Generate a distinct UUID per operation. Reuse it unchanged on retries."),
};
const input = z.strictObject({
  ...requestFields,
  name: z.string().trim().min(1).max(60).regex(/^[^\x00-\x1f\x7f]+$/)
    .describe("New app name approved by the owner. Do not include secrets."),
});
const addHost = z.strictObject({
  ...requestFields,
  hostname: z.string().trim().toLowerCase().min(3).max(253).regex(/^[a-z0-9.-]+$/)
    .describe("Exact public hostname, such as hooks.example.com. No wildcard, port or path."),
});
const configure = z.strictObject({
  ...requestFields,
  appId: z.uuid().toLowerCase().describe("ID returned by byle_create_application on this connection."),
  url: z.url({ protocol: /^https$/ }).max(2048).regex(/^[^?#\\\s]+$/)
    .describe("Public HTTPS endpoint without credentials, query or fragment, on an allowed host."),
});
const hostResult = z.strictObject({
  environment: requestFields.environment, hostname: addHost.shape.hostname,
});
const webhookResult = hostResult.extend({ appId: z.uuid(), secretClaimable: z.boolean() });
const annotations = {
  readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true,
};
type Submit = (path: "applications" | "webhook-hosts" | "webhooks", body: object) => Promise<Response>;
const created = z.strictObject({
  id: z.uuid(),
  environment: z.enum(["sandbox", "live"]),
  keyPrefix: z.string().regex(/^bg_[a-f0-9]{8}$/),
  keyClaimable: z.boolean(),
});
const output = created.extend({ name: z.string(), dashboardUrl: z.url(), nextStep: z.string() });

function failure(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

export function createAppServer(
  origin: string,
  mode: Environment,
  submit: Submit,
  webhooks: boolean,
) {
  const server = new McpServer(
    { name: "byle-apps-mcp-server", version: "1.1.0", title: "Byle applications" },
    {
      instructions: `This connection creates applications in ${mode} only. Confirm the app name and environment with the owner before acting. Never ask for a secret. Direct the owner to API keys for one-time collection.` +
        (webhooks ? " For explicit webhook setup requests, confirm the exact public destination. Add the hostname first, then configure the app. Use different UUIDs for each operation." : ""),
    },
  );
  server.registerTool("byle_create_application", {
    title: "Create a Byle application and API key",
    description: `Create a new app in ${mode} only on explicit owner request. Generates one API key for the owner to reveal in the dashboard. Returns only app metadata and the dashboard link. Reuse the same idempotencyKey on every retry. Cannot rotate or retrieve keys.`,
    annotations,
    inputSchema: input.extend({ environment: z.literal(mode) }),
    outputSchema: output.extend({ environment: z.literal(mode) }),
  }, async (args) => {
    if (args.environment !== mode)
      return failure(`This connection is for ${mode}. Use the requested environment's endpoint and token.`);
    try {
      const result = await submit("applications", args);
      if (result.status === 401)
        return failure("Access expired or revoked. Check the MCP token in Integration.");
      if (result.status === 409)
        return failure("The name or request ID is already in use. Check API keys before trying again.");
      if (result.status === 429)
        return failure("Creation limit reached. Wait before retrying with the same request ID.");
      if (result.status === 400)
        return failure("Check the application name, request ID and environment.");
      if (!result.ok) throw new Error();
      // Never relay the raw upstream response, even on errors.
      const app = created.parse(await result.json());
      if (app.environment !== mode) throw new Error();
      const data = {
        ...app, name: args.name, dashboardUrl: origin + "/?view=keys",
        nextStep: app.keyClaimable
          ? "In API keys, choose Reveal key within one hour of creation. Save it as GATEWAY_KEY in backend secrets."
          : "Key already collected or expired. Check API keys before rotating a key.",
      };
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    } catch {
      return failure("Creation could not be confirmed. Retry with the same name, environment and idempotencyKey.");
    }
  });
  if (webhooks) registerWebhookTools(server, origin, mode, submit);
  return server;
}

function webhookError(status: number) {
  switch (status) {
    case 400: return failure("Check the public hostname, DNS and HTTPS URL. Allow the exact hostname first.");
    case 401: case 403: return failure("Check the token and Allow webhook setup permission in Integration.");
    case 404: return failure("Use an active app created by this token.");
    case 409: return failure("The request conflicts with a previous change. Check the app and allowlist in API keys.");
    case 429: return failure("Rate limit reached. Wait before retrying with the same request ID.");
    default: return failure("Setup could not be confirmed. Retry with the same arguments and idempotencyKey.");
  }
}

function registerWebhookTools(server: McpServer, origin: string, mode: Environment, submit: Submit) {
  const mismatch = () => failure(`This connection is for ${mode}. Use the requested workspace and token.`);
  server.registerTool("byle_add_webhook_host", {
    title: "Allow a public webhook hostname",
    description: `Allow an exact public hostname for every app in ${mode}. Only use an owner-approved hostname. Cannot remove hosts or change existing app URLs.`,
    annotations,
    inputSchema: addHost.extend({ environment: z.literal(mode) }),
    outputSchema: hostResult.extend({ environment: z.literal(mode) }),
  }, async (args) => {
    if (args.environment !== mode) return mismatch();
    try {
      const res = await submit("webhook-hosts", args);
      if (!res.ok) return webhookError(res.status);
      const data = hostResult.parse(await res.json());
      if (data.environment !== mode || data.hostname !== args.hostname) return webhookError(502);
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    } catch {
      return webhookError(502);
    }
  });

  server.registerTool("byle_configure_webhook", {
    title: "Configure a new application's webhook",
    description: `Set the initial webhook for an app created by this token in ${mode}. Use byle_add_webhook_host first. A signing secret is generated for owner pickup. Cannot expose, replace or rotate a secret.`,
    annotations,
    inputSchema: configure.extend({ environment: z.literal(mode) }),
    outputSchema: webhookResult.extend({ environment: z.literal(mode), dashboardUrl: z.url(), nextStep: z.string() }),
  }, async (args) => {
    if (args.environment !== mode) return mismatch();
    const url = new URL(args.url);
    if (url.username || url.password || url.port) return webhookError(400);
    try {
      const res = await submit("webhooks", args);
      if (!res.ok) return webhookError(res.status);
      const configured = webhookResult.parse(await res.json());
      if (configured.environment !== mode || configured.appId !== args.appId ||
          configured.hostname !== url.hostname) return webhookError(502);
      const data = {
        ...configured, dashboardUrl: origin + "/?view=keys",
        nextStep: configured.secretClaimable
          ? "In API keys, choose Reveal signing secret within one hour. Save it as GATEWAY_WEBHOOK_SECRET in backend secrets."
          : "The signing secret was already collected or expired. Check Keys & webhooks before rotating it.",
      };
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    } catch {
      return webhookError(502);
    }
  });
}
