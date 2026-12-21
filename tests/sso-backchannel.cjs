// Preload in the Sandbox fixture only. Redirect even server-side fetches to
// loopback so the browser test never contacts either deployed dashboard.
const http = require("node:http");
const original = globalThis.fetch;
if (process.env.BYLE_SSO_WORKSPACE !== "sandbox" || process.env.API_ORIGIN !== "http://127.0.0.1:4000")
  throw Error("Expected the local Sandbox SSO fixture");
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url || input);
  if (url.href === "https://live-gateway.byle.me/sso/session") {
    return new Promise((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1", port: 3001, method: "POST", path: "/sso/session",
        headers: {
          ...Object.fromEntries(new Headers(init.headers)),
          host: "live-gateway.byle.me", "x-forwarded-proto": "https",
        },
      }, (res) => {
        const data = [];
        res.on("data", chunk => data.push(chunk));
        res.on("end", () => resolve(new Response(Buffer.concat(data), { status: res.statusCode, headers: res.headers })));
      });
      req.on("error", reject);
      req.end(init.body);
    });
  }
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")
    throw Error("External calls disabled in SSO test");
  return original(input, init);
};
