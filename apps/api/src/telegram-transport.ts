export function isBotToken(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{4,15}:[A-Za-z0-9_-]{30,64}$/.test(value);
}

export function isChatId(value: unknown): value is string {
  return typeof value === "string" && (
    (/^-?[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value))) ||
    /^@[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(value)
  );
}

type DeliveryResult =
  | { ok: true }
  | { ok: false; retryable: boolean; retryAfter?: number; reason: string };

export async function sendTelegram(
  token: string,
  chatId: string,
  text: string,
): Promise<DeliveryResult> {
  if (!isBotToken(token) || !isChatId(chatId)) {
    return { ok: false, retryable: false, reason: "Check the Telegram bot token and chat ID." };
  }

  // The bot token is part of the URL. Never forward redirects, transport
  // exceptions, or Telegram's raw response to logs or the delivery queue.
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        link_preview_options: { is_disabled: true },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    const body = await response.json().catch(() => null);
    if (response.ok && body?.ok === true && Number.isSafeInteger(body.result?.message_id)) {
      return { ok: true };
    }
    const status = response.ok ? body?.error_code : response.status;
    if (status === 429) {
      const seconds = body?.parameters?.retry_after;
      return {
        ok: false,
        retryable: true,
        retryAfter: Number.isSafeInteger(seconds) ? Math.max(1, Math.min(3600, seconds)) : 60,
        reason: "Telegram requested a slower delivery rate.",
      };
    }
    if (status === 401 || status === 404) {
      return { ok: false, retryable: false, reason: "Check the Telegram bot token." };
    }
    if (status === 400 || status === 403) {
      return { ok: false, retryable: false, reason: "Check the chat ID and bot permissions." };
    }
    return {
      ok: false,
      retryable: status === 408 || status >= 500,
      reason: "Telegram did not confirm delivery.",
    };
  } catch {
    return { ok: false, retryable: true, reason: "Could not reach Telegram." };
  }
}
