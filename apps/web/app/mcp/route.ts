import { createMcpHandler } from "@modelcontextprotocol/server";
import { createByleServer } from "../../lib/mcp/server";

export const runtime = "nodejs";

// Only known public hosts can supply URLs to generated integration instructions.
// Never build destinations from forwarded host or arbitrary Origin values.
function trustedOrigin(request: Request) {
  const host = request.headers.get("host");
  if (host === "gateway.byle.me" || host === "live-gateway.byle.me") return "https://" + host;
  if (
    host &&
    process.env.MCP_PUBLIC_ORIGIN === "https://" + host &&
    /^[a-z0-9.-]+(?::\d{1,5})?$/.test(host)
  ) {
    return process.env.MCP_PUBLIC_ORIGIN;
  }
  if (host && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(host)) {
    try {
      return new URL("http://" + host).origin;
    } catch {
      return null;
    }
  }
  return null;
}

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

// The trusted VPS proxy overwrites X-Forwarded-For. Bound memory and work
// independently of the owner sign-in and merchant request limits.
const clients = new Map<string, number>();
let minute = 0;
function limited(request: Request) {
  const window = Math.floor(Date.now() / 60000);
  if (minute !== window) {
    clients.clear();
    minute = window;
  }
  const address =
    process.env.TRUST_PROXY === "true"
      ? request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim().slice(0, 64)
      : undefined;
  const key = address || "local";
  const used = clients.get(key) ?? 0;
  if (used >= 180 || (!used && clients.size >= 10000)) return true;
  clients.set(key, used + 1);
  return false;
}

async function handle(request: Request) {
  const origin = trustedOrigin(request);
  const supplied = request.headers.get("origin");
  if (!origin || (supplied !== null && supplied !== origin)) {
    return new Response("Invalid origin", { status: 403 });
  }
  if (request.method !== "POST") {
    return new Response("Connect an MCP client using Streamable HTTP POST.", {
      status: 405,
      headers: { Allow: "POST" },
    });
  }
  if (request.headers.has("authorization") || new URL(request.url).search) {
    return new Response("Use the plain MCP URL without credentials or query parameters.", {
      status: 400,
    });
  }
  if (limited(request)) {
    return new Response("Too many requests. Retry in one minute.", {
      status: 429,
      headers: { "Retry-After": "60" },
    });
  }
  const response = await handler.fetch(request);
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}

export { handle as POST, handle as GET, handle as DELETE };
