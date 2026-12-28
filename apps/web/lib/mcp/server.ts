import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import {
  gatewayApiOrigin,
  integrationWebOrigin,
  integrationGuide,
  integrationGuides,
  integrationPrompt,
} from "../integration-prompt";
import { examples } from "./examples";
import { fixtureSchema, scenario, webhookFixture } from "./fixtures";

const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const topic = z.enum(["all", "setup", "payments", "checkout", "webhooks", "tests"]);
const example = z.enum(["payments", "webhook", "checkout"]);
const requestBody = z.strictObject({
  orderId: z
    .string()
    .regex(/^[a-zA-Z0-9_.-]{1,100}$/)
    .describe("Synthetic order ID, e.g. order-1049"),
  amount: z.number().int().min(1).max(100000000).describe("Whole kyat, e.g. 25000"),
  currency: z.literal("MMK").optional(),
  description: z.string().max(200).optional(),
});
const retryMessages = {
  valid: "The sample meets the create schema. Only your backend can submit it.",
  replay:
    "Same details. The gateway returns the existing payment for this application and order ID.",
  conflict: "HTTP 409. Use the original amount and description with this order ID.",
  different_order:
    "A different order ID may create another payment. Preserve the original ID on retries.",
};

function reply<T extends Record<string, unknown>>(data: T, text = JSON.stringify(data)) {
  return { content: [{ type: "text" as const, text }], structuredContent: data };
}

// This module is intentionally independent of API clients, sessions and merchant secrets.
export function createByleServer(origin: string) {
  const webOrigin = integrationWebOrigin(origin);
  const server = new McpServer(
    { name: "byle-gateway-mcp-server", version: "1.0.0", title: "Byle Gateway" },
    {
      instructions:
        "Use byle_get_integration_guide first. This is a read-only coding reference. Use synthetic examples only. Keep credentials and private checkout data out of tool calls.",
    },
  );
  const guides = integrationGuides(webOrigin);
  const apiOrigin = gatewayApiOrigin(webOrigin);

  server.registerTool(
    "byle_get_integration_guide",
    {
      title: "Read the Byle integration guide",
      description:
        "Get the MMQR implementation contract and the correct API and checkout origins. Omit topic for the full workflow or request a section such as webhooks.",
      annotations,
      inputSchema: z.strictObject({
        topic: topic.default("all").describe("Implementation section"),
      }),
      outputSchema: z.object({
        topic,
        apiOrigin: z.string(),
        webOrigin: z.string(),
        guide: z.string(),
      }),
    },
    async ({ topic }) => {
      const guide = topic === "all" ? integrationGuide(webOrigin) : guides[topic];
      return reply(
        { topic, apiOrigin, webOrigin, guide },
        "Payment API " + apiOrigin + "\nCheckout " + webOrigin + "\n\n" + guide,
      );
    },
  );

  server.registerTool(
    "byle_get_code_example",
    {
      title: "Get a server-side JavaScript example",
      description:
        "Read Node.js code for creating, reading and refreshing a payment, checking a webhook signature, or deciding when the embedded QR may be shown.",
      annotations,
      inputSchema: z.strictObject({
        example: example.describe("Choose payments, webhook or checkout"),
      }),
      outputSchema: z.object({ example, notes: z.string(), code: z.string() }),
    },
    async ({ example }) => {
      const { notes, code } = examples[example];
      return reply({ example, notes, code }, notes + "\n\n```js\n" + code + "\n```");
    },
  );

  server.registerTool(
    "byle_validate_payment_request",
    {
      title: "Check a synthetic payment request",
      description:
        "Validate a sample POST /v1/payments JSON body. Optionally compare it to a previous attempt for retry safety. Use dummy data only. Never supply credentials or customer details. No payment is created or looked up.",
      annotations,
      inputSchema: z.strictObject({
        request: requestBody.describe("Example creation body"),
        previous: requestBody.optional().describe("Original synthetic body when testing a retry"),
      }),
      outputSchema: z.object({
        outcome: z.enum(["valid", "replay", "conflict", "different_order"]),
        guidance: z.string(),
      }),
    },
    async ({ request, previous }) => {
      let outcome: keyof typeof retryMessages = "valid";
      if (previous) {
        if (previous.orderId !== request.orderId) outcome = "different_order";
        else if (
          previous.amount !== request.amount ||
          (previous.description ?? "") !== (request.description ?? "")
        )
          outcome = "conflict";
        else outcome = "replay";
      }
      return reply({ outcome, guidance: retryMessages[outcome] }, retryMessages[outcome]);
    },
  );

  server.registerTool(
    "byle_get_test_fixture",
    {
      title: "Get a signed synthetic webhook test",
      description:
        "Get a deterministic, local-only webhook test with exact body bytes, signed headers, synthetic order, frozen clock and expected outcome. Try duplicate or late_pending to test exactly-once fulfillment.",
      annotations,
      inputSchema: z.strictObject({
        scenario: scenario.default("success").describe("Local webhook case"),
      }),
      outputSchema: fixtureSchema,
    },
    async ({ scenario }) => reply(webhookFixture(scenario)),
  );

  for (const [section, text] of Object.entries(guides)) {
    server.registerResource(
      "byle-" + section,
      "byle://integration/" + section,
      { title: "Byle " + section, mimeType: "text/markdown" },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text }] }),
    );
  }
  server.registerPrompt(
    "byle_integrate_mmqr",
    {
      title: "Implement Byle MMQR checkout",
      description:
        "Inspect the application, integrate Byle, and verify checkout and fulfillment with local tests.",
    },
    async () => ({
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: integrationPrompt(webOrigin) },
        },
      ],
    }),
  );
  return server;
}
