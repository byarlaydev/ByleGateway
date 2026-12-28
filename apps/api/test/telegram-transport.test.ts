import assert from "node:assert/strict";
import test from "node:test";
import { isBotToken, isChatId, sendTelegram } from "../src/telegram-transport";

const token = "123456789:" + "a_-12".repeat(7);
const chat = "-1001234567890";

test("validates bot token and chat ID before attempting delivery", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  assert.ok(isBotToken(token));
  for (const value of [null, 10, undefined, "bad", token + "/getMe", token + "?x", token + "\n"])
    assert.equal(isBotToken(value), false);
  for (const value of ["123456789", chat, "@channel_name"]) assert.ok(isChatId(value));
  for (const value of [null, 10, "", "0", "-", "-0", "01", "9007199254740992", "channel", "@broken/link"])
    assert.equal(isChatId(value), false);

  for (const [key, id] of [[token + "/getMe", chat], [token, ""]]) {
    const result = await sendTelegram(key, id, "test");
    assert.ok(!result.ok && !result.retryable);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("sends plain text to a fixed HTTPS endpoint with previews disabled", async (t) => {
  const text = "Payment <test> & 1,500 MMK";
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ ok: true, result: { message_id: 140 } }),
  );
  assert.deepEqual(await sendTelegram(token, chat, text), { ok: true });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, `https://api.telegram.org/bot${token}/sendMessage`);
  assert.ok(options && typeof options.body === "string");
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "error");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(new Headers(options.headers).get("Content-Type"), "application/json");
  assert.deepEqual(JSON.parse(options.body), {
    chat_id: chat,
    text,
    link_preview_options: { is_disabled: true },
  });
});

test("requires an API acknowledgement and never exposes provider or exception details", async (t) => {
  const secret = `sensitive ${token} ${chat}`;
  const send = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  for (const status of [200, 400, 401, 403, 404, 408, 500, 503]) {
    send.mock.mockImplementation(async () =>
      Response.json({ ok: true, description: secret, result: { message_id: "invalid" } }, { status }),
    );
    const result = await sendTelegram(token, chat, secret);
    assert.ok(!result.ok);
    assert.equal(result.retryable, status === 408 || status >= 500);
    assert.doesNotMatch(JSON.stringify(result), /sensitive|123456789/);
  }
  send.mock.mockImplementation(async () => new Response(secret, { status: 502 }));
  const badGateway = await sendTelegram(token, chat, secret);
  assert.ok(!badGateway.ok && badGateway.retryable);
  send.mock.mockImplementation(async () => { throw new Error(secret); });
  const timeout = await sendTelegram(token, chat, secret);
  assert.ok(!timeout.ok && timeout.retryable);
  assert.doesNotMatch(JSON.stringify(timeout), /sensitive|123456789/);
});

test("honors bounded Telegram retry hints and never retries inside the sender", async (t) => {
  const send = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  for (const [seconds, expected] of [[37, 37], [0, 1], [7200, 3600], ["bad", 60]]) {
    send.mock.mockImplementation(async () =>
      Response.json({ ok: false, error_code: 429, parameters: { retry_after: seconds } }, { status: 429 }),
    );
    const result = await sendTelegram(token, chat, "test");
    assert.ok(!result.ok && result.retryable);
    assert.equal(result.retryAfter, expected);
  }
  assert.equal(send.mock.callCount(), 4);
});
