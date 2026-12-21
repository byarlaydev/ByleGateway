import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { Environment } from "../workspace";

const input = z.strictObject({
  name: z.string().trim().min(1).max(60).regex(/^[^\x00-\x1f\x7f]+$/)
    .describe("New app name approved by the owner. Do not include secrets."),
  environment: z.enum(["sandbox", "live"]).describe("Must match the connected workspace."),
  idempotencyKey: z.string().regex(/^[a-zA-Z0-9_.-]{8,100}$/)
    .describe("Generate one UUID for this creation and reuse it unchanged on retries."),
});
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
  submit: (body: z.infer<typeof input>) => Promise<Response>,
) {
  const server = new McpServer(
    { name: "byle-apps-mcp-server", version: "1.0.0", title: "Byle applications" },
    {
      instructions: `This connection creates applications in ${mode} only. Confirm the app name and environment with the owner before acting. Never ask for a secret. Direct the owner to the dashboard to collect the API key.`,
    },
  );
  server.registerTool("byle_create_application", {
    title: "Create a Byle application and API key",
    description: `Create a new app in ${mode} only on explicit owner request. Generates one API key for the owner to reveal in the dashboard. Returns only app metadata and the dashboard link. Reuse the same idempotencyKey on every retry. Cannot rotate or retrieve keys.`,
    annotations: {
      readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true,
    },
    inputSchema: input,
    outputSchema: output,
  }, async (args) => {
    if (args.environment !== mode)
      return failure(`This connection is for ${mode}. Use the requested environment's endpoint and token.`);
    try {
      const result = await submit(args);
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
  return server;
}
