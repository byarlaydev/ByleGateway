# Byle Gateway performance checks

Run `npm run build` followed by `node tests/performance.cjs` with Playwright and Chrome available, as for the SSO browser test. The test starts Next.js and a read-only fixture API on loopback. It uses a fresh Chrome context for each load, with cache disabled, 40 ms latency and 750,000 bytes/s downstream. Each route gets one warm-up and five measured loads. Compare medians on the same machine.

The script checks the transaction table at 1320 × 900 and hosted checkout at 390 × 844 with 2× pixel density. It also opens transaction details and the integration guide, expands the mobile order details and checks rate-limit recovery and QR expiry. The timing budget allows for slower machines. The byte budgets catch changes independent of CPU speed.

## Measurements against f842cb3

These are local synthetic measurements. They exclude real provider latency. Resource bytes count encoded subresources and exclude the HTML document. Use production browser telemetry to confirm customer impact if available.

| Experiment | Before → after | Decision |
| --- | --- | --- |
| Debounce only text input | Transaction rows visible in 871 → 665 ms | Keep. A new report starts on the next task and rapid typing still coalesces. |
| Resize the separate brand image with Next | 302,180 → 13,346 bytes at 2× | Keep. The original asset and payment QR payload are unchanged. |
| Defer QR creation code on the dashboard | 245,324 → 233,254 initial JS bytes | Keep. Hosted checkout still loads the QR renderer directly. |
| Use native disclosure and retry controls in checkout | 165,792 → 155,056 initial JS bytes | Keep. Mobile disclosure and retry are exercised in Chrome. |
| Split integration and Telegram panels | 232,719 → 227,456 initial dashboard JS bytes | Keep. Panel code loads on first use. |
| Split app management and isolate the guide from URL helpers | 227,456 → 209,749 initial dashboard JS bytes | Keep. App controls and scoped links have browser coverage. |
| Wake receipt on expiry or retry | 6 → 3 one-second callbacks while pending and 3 → 0 after success over 3.45 seconds | Keep. Only the visible QR counts down. |
| Combine setup status reads | 3 → 1 SQL calls | Keep. Missing worker and callback records are covered. |
| Reuse the unfiltered report total and simplify time buckets | 100.0 → 59.6 ms annual report, 13.3 → 13.3 ms weekly | Keep. One fewer query on all unfiltered ranges. No weekly latency claim. |

The combined run showed the first transaction rows in 671 ms. Checkout resources fell from 537,266 to 241,007 bytes. The QR appeared in 581 vs 573 ms, within normal variation. Keep first-QR timing separate from total bytes.

The report comparison used 64 apps and 96,000 synthetic payments, three warm-ups and 21 interleaved single calls on local PostgreSQL. `npm run test:reports -w apps/api` checks query count, plans, filtered totals and bucket edges on a smaller disposable fixture. Use a local test database only. Amounts are still summed exactly. Only chart time intervals use floating-point arithmetic.
