// Only known public hosts can supply URLs to generated integration instructions.
// Never build destinations from forwarded host or arbitrary Origin values.
export function trustedOrigin(request: Request) {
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

export function checkRequest(request: Request, allowBearer = false) {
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
  if ((!allowBearer && request.headers.has("authorization")) || new URL(request.url).search) {
    return new Response("Check the endpoint and remove query parameters. Only /mcp/apps accepts a bearer token.", {
      status: 400,
    });
  }
  if (limited(request)) {
    return new Response("Too many requests. Retry in one minute.", {
      status: 429,
      headers: { "Retry-After": "60" },
    });
  }
  return origin;
}

export function noStore(response: Response) {
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}
