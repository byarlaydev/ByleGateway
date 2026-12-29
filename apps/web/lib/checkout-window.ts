export const checkoutWindowSeconds = 15 * 60;

// The API uses delta seconds. A reverse proxy can use an HTTP date instead.
export function checkoutRetryAt(status: number, retryAfter: string | null, now: number) {
  if (status !== 429 && status !== 503) return 0;
  const header = retryAfter?.trim();
  if (header && /^\d+$/.test(header)) {
    const ms = Number(header) * 1000;
    if (Number.isSafeInteger(ms)) return now + ms;
  } else if (header) {
    const timestamp = Date.parse(header);
    if (Number.isFinite(timestamp)) return Math.max(now, timestamp);
  }
  return status === 429 ? now + 60_000 : 0;
}

export function checkoutRemaining(expiresAt: string, now: number) {
  const remaining = Math.ceil((Date.parse(expiresAt) - now) / 1000);
  return Number.isFinite(remaining)
    ? Math.max(0, Math.min(checkoutWindowSeconds, remaining))
    : 0;
}
