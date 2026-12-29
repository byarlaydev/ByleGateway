import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { domainToASCII } from "node:url";
import { auditLog } from "./audit";
import { db } from "./db";

function environmentHosts() {
  return new Set((process.env.WEBHOOK_ALLOWED_HOSTS || "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean));
}

export function normalizeWebhookHost(value: unknown) {
  const host = typeof value === "string" ? value.trim().toLowerCase() : "";
  const labels = host.split(".");
  if (
    host.length > 253 ||
    labels.length < 2 ||
    labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
    !/^[a-z]/.test(labels.at(-1)!) ||
    domainToASCII(host) !== host ||
    /\.(?:localhost|local|internal|home|lan)$/.test(host)
  ) {
    throw new BadRequestException("Enter a public hostname like hooks.example.com without a scheme, path, port or wildcard.");
  }
  return host;
}

export async function listWebhookHosts(client: Pick<typeof db, "query"> = db) {
  const configured = environmentHosts();
  const { rows } = await client.query<{ hostname: string }>("SELECT hostname FROM webhook_hosts");
  const hosts = new Set([...configured, ...rows.map((row) => row.hostname)]);
  return {
    hosts: [...hosts].sort().map((hostname) => ({
      hostname,
      source: configured.has(hostname) ? "environment" : "dashboard",
    })),
  };
}

// Read the current policy on each save. MCP writes also lock the matching row.
export async function webhookHostAllowed(hostname: string, client?: PoolClient) {
  if (environmentHosts().has(hostname)) return true;
  const result = await (client ?? db).query(
    "SELECT 1 FROM webhook_hosts WHERE hostname=$1" + (client ? " FOR SHARE" : ""),
    [hostname],
  );
  return result.rowCount === 1;
}

// A fresh snapshot for one delivery batch. A removal takes effect on the next retry.
export async function allowedDeliveryHosts(hostnames: string[]) {
  const allowed = environmentHosts();
  const requested = [...new Set(hostnames)].filter((host) => !allowed.has(host));
  if (requested.length) {
    const { rows } = await db.query<{ hostname: string }>(
      "SELECT hostname FROM webhook_hosts WHERE hostname=ANY($1::text[])",
      [requested],
    );
    for (const { hostname } of rows) allowed.add(hostname);
  }
  return allowed;
}

export async function changeWebhookHost(action: "add" | "remove", value: unknown) {
  const hostname = normalizeWebhookHost(value);
  if (environmentHosts().has(hostname))
    throw new ConflictException("This hostname is managed by the server configuration.");
  // A broken DNS record must never prevent removal.
  if (action === "add") await webhookAddresses(hostname);
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    if (action === "add") {
      const result = await client.query(
        "INSERT INTO webhook_hosts(hostname) VALUES($1) ON CONFLICT DO NOTHING", [hostname],
      );
      if (!result.rowCount) throw new ConflictException("This hostname is already allowed.");
    } else {
      const result = await client.query("DELETE FROM webhook_hosts WHERE hostname=$1", [hostname]);
      if (!result.rowCount) throw new NotFoundException("This hostname is no longer on the allowlist.");
    }
    await auditLog(action === "add" ? "webhook_host.added" : "webhook_host.removed", { hostname }, client);
    const result = await listWebhookHosts(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["192.0.0.0", 24],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::", 96],
  ["64:ff9b::", 96],
  ["2002::", 16],
  ["2001::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const)
  blocked.addSubnet(address, prefix, "ipv6");
export function publicAddress(address: string, family: number) {
  return (
    isIP(address) === family &&
    !(family === 6 && address.toLowerCase().startsWith("::ffff:")) &&
    !blocked.check(address, family === 6 ? "ipv6" : "ipv4")
  );
}
export async function webhookAddresses(hostname: string) {
  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  let addresses: Awaited<ReturnType<typeof lookup>>[];
  try {
    addresses = await Promise.race([
      lookup(hostname, { all: true }),
      new Promise<never>((_, reject) => {
        dnsTimer = setTimeout(() => reject(new Error("DNS timeout")), 5000);
      }),
    ]);
  } catch {
    throw new BadRequestException("Cannot resolve webhook hostname. Check the URL and try again.");
  } finally {
    clearTimeout(dnsTimer);
  }
  if (
    !addresses.length ||
    addresses.some((a) => !publicAddress(a.address, a.family))
  )
    throw new BadRequestException("Webhook must resolve only to public internet addresses. Private and local addresses are blocked.");
  return addresses;
}
