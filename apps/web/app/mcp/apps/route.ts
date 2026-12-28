import { createMcpHandler } from "@modelcontextprotocol/server";
import { environmentForHost } from "../../../lib/workspace";
import { createAppServer } from "../../../lib/mcp/apps";
import { checkRequest, noStore } from "../../../lib/mcp/transport";

export const runtime = "nodejs";

function unauthorized() {
  return noStore(new Response("Use a valid app creation token from Integration.", {
    status: 401, headers: { "WWW-Authenticate": 'Bearer realm="byle-apps"' },
  }));
}

async function handle(request: Request) {
  const origin = checkRequest(request, true);
  if (typeof origin !== "string") return noStore(origin);
  if (environmentForHost(new URL(origin).host) === "sandbox") return noStore(new Response(null, { status: 410 }));
  const token = /^Bearer (byle_mcp_[0-9a-f]{64})$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return unauthorized();

  // Never forward caller-supplied URLs, headers, cookies or redirects. The app
  // token cannot authenticate against the payment API or dashboard proxy.
  const internal = (path: "access" | "applications" | "webhook-hosts" | "webhooks", body?: object) =>
    fetch((process.env.API_ORIGIN || "http://127.0.0.1:4000") + "/admin/mcp/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + process.env.OWNER_TOKEN,
        "X-Byle-MCP-Token": token,
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  try {
    const access = await internal("access");
    if (access.status === 401) return unauthorized();
    if (access.status === 429) return noStore(new Response("Retry later", { status: 429 }));
    if (!access.ok) throw new Error();
    const { environment, webhooks } = await access.json();
    const expected = environmentForHost(new URL(origin).host);
    if ((environment !== "live" && environment !== "sandbox") || (expected && expected !== environment))
      throw new Error();

    const handler = createMcpHandler(
      () => createAppServer(origin, environment, internal, webhooks === true),
      { maxRequestBodySize: 32768, maxSubscriptions: 0, logger: {} },
    );
    return noStore(await handler.fetch(request));
  } catch {
    return noStore(new Response("Private MCP unavailable. Check the workspace configuration.", {
      status: 503,
    }));
  }
}

export { handle as POST, handle as GET, handle as DELETE };
