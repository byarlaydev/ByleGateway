import { hash } from "./rules";

// Single-process fixed windows. Hosted checkouts all arrive via Next.js, so
// their shared socket address cannot identify individual payment sessions.
export class GatewayRateLimits {
  private readonly clients = new Map<string, number>();
  private readonly checkouts = new Map<string, number>();
  private checkoutTotal = 0;
  private resetAt = 0;

  retryAfter(method: string, path: string, client: string, now = Date.now()) {
    if (now >= this.resetAt) {
      this.clients.clear();
      this.checkouts.clear();
      this.checkoutTotal = 0;
      this.resetAt = now + 60_000;
    }
    const seconds = Math.ceil((this.resetAt - now) / 1000);
    const checkout = (method === "GET" || method === "HEAD") &&
      /^\/public\/checkout\/([a-f0-9]{64})\/?$/i.exec(path);
    if (checkout) {
      // Bound distinct keys even for invalid tokens. Rejected requests
      // from one busy checkout don't consume another checkout's allowance.
      if (this.checkoutTotal >= 12_000) return seconds;
      const key = hash(checkout[1].toLowerCase());
      const count = this.checkouts.get(key) ?? 0;
      if (count >= 60) return seconds;
      this.checkouts.set(key, count + 1);
      this.checkoutTotal++;
    } else {
      const count = this.clients.get(client) ?? 0;
      if (count >= 600) return seconds;
      this.clients.set(client, count + 1);
    }
    return 0;
  }
}
