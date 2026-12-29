import { BadRequestException } from "@nestjs/common";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";
import { request } from "node:https";
import { allowedDeliveryHosts, webhookAddresses, webhookHostAllowed } from "./webhook-hosts";

function parseWebhookUrl(value: unknown) {
  if (typeof value !== "string" || value.length > 2048)
    throw new BadRequestException("Invalid webhook URL");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BadRequestException("Invalid webhook URL");
  }
  if (url.protocol !== "https:" || url.username || url.password || value.includes("#") || url.port)
    throw new BadRequestException("Use an HTTPS URL on port 443 without credentials or a fragment.");
  return url;
}
export async function validateWebhookUrl(value: unknown) {
  const url = parseWebhookUrl(value);
  if (!(await webhookHostAllowed(url.hostname)))
    throw new BadRequestException("Add this hostname to the webhook allowlist under API keys first.");
  return url.toString();
}
function encryptionKey() {
  const secret = process.env.WEBHOOK_ENCRYPTION_KEY;
  if (!secret || secret.length < 32 || secret.startsWith("replace-"))
    throw new BadRequestException(
      "Set WEBHOOK_ENCRYPTION_KEY (32+ characters) before enabling webhooks",
    );
  return createHash("sha256").update(secret).digest();
}
export function generateWebhookSecret() {
  return "whsec_" + randomBytes(32).toString("hex");
}
export function seal(secret: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  return [
    iv.toString("hex"),
    Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]).toString(
      "hex",
    ),
    cipher.getAuthTag().toString("hex"),
  ].join(".");
}
export function unseal(value: string) {
  const [iv, body, tag] = value.split(".");
  const cipher = createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    Buffer.from(iv, "hex"),
    { authTagLength: 16 },
  );
  cipher.setAuthTag(Buffer.from(tag, "hex"));
  return Buffer.concat([
    cipher.update(Buffer.from(body, "hex")),
    cipher.final(),
  ]).toString("utf8");
}
export function deliverySignature(
  secret: string,
  timestamp: string,
  payload: string,
) {
  return createHmac("sha256", secret)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
}
export async function approveWebhookUrl(value: unknown) {
  const url = await validateWebhookUrl(value);
  await webhookAddresses(new URL(url).hostname);
  return url;
}
export async function sendWebhook(
  urlValue: string,
  encryptedSecret: string,
  payload: string,
  id: string,
): Promise<number> {
  return deliverWebhook(new URL(await validateWebhookUrl(urlValue)), encryptedSecret, payload, id);
}

export async function batchWebhookSender(values: string[]): Promise<typeof sendWebhook> {
  const destinations = new Map<string, URL>();
  for (const value of values) {
    try {
      destinations.set(value, parseWebhookUrl(value));
    } catch (error) {
      // Invalid queued URLs fail individually, without dropping other deliveries.
      if (!(error instanceof BadRequestException)) throw error;
    }
  }
  const allowed = await allowedDeliveryHosts([...destinations.values()].map((url) => url.hostname));
  return async (value, encryptedSecret, payload, id) => {
    const url = destinations.get(value);
    if (!url || !allowed.has(url.hostname))
      throw new BadRequestException("Webhook destination is invalid or missing from the allowlist.");
    return deliverWebhook(url, encryptedSecret, payload, id);
  };
}

async function deliverWebhook(
  url: URL,
  encryptedSecret: string,
  payload: string,
  id: string,
): Promise<number> {
  const addresses = await webhookAddresses(url.hostname);
  const address = addresses[0],
    timestamp = Math.floor(Date.now() / 1000).toString();
  return new Promise((resolve, reject) => {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const req = request(
      url,
      {
        method: "POST",
        family: address.family,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          "Byle-Event-Id": id,
          "Byle-Timestamp": timestamp,
          "Byle-Signature": deliverySignature(
            unseal(encryptedSecret),
            timestamp,
            payload,
          ),
        },
        lookup: (_hostname, _options, callback) =>
          callback(null, address.address, address.family),
      },
      (res) => {
        clearTimeout(deadline);
        const status = res.statusCode || 0;
        res.destroy();
        resolve(status);
      },
    );
    deadline = setTimeout(
      () => req.destroy(new Error("Webhook timeout")),
      10000,
    );
    req.on("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    req.end(payload);
  });
}
