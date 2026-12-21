import { createMcpHandler } from "@modelcontextprotocol/server";
import { createByleServer } from "../../lib/mcp/server";
import { checkRequest, noStore, trustedOrigin } from "../../lib/mcp/transport";

export const runtime = "nodejs";

const handler = createMcpHandler(
  ({ requestInfo }) => {
    const origin = requestInfo && trustedOrigin(requestInfo);
    if (!origin) throw new Error("Unknown MCP host");
    return createByleServer(origin);
  },
  {
    maxRequestBodySize: 32768,
    maxSubscriptions: 0,
    logger: {},
  },
);

async function handle(request: Request) {
  const origin = checkRequest(request);
  return noStore(typeof origin === "string" ? await handler.fetch(request) : origin);
}

export { handle as POST, handle as GET, handle as DELETE };
