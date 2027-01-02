import "reflect-metadata";
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Module,
  NotFoundException,
  Param,
  Post,
  Req,
  Query,
  Res,
  UnauthorizedException,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { Request, Response } from "express";
import type { RawBodyRequest } from "@nestjs/common";
import { db } from "./db";
import { deleteApp } from "./delete-app";
import { sandboxSession } from "./sandbox-sessions";
import {
  claimAppKey, createMcpApplication,
  issueMcpToken, listMcpTokens, mcpAccess, revokeMcpToken,
} from "./mcp-apps";
import { equal, hash, publicHttpsOrigin, verifyCallback } from "./rules";
import { providerMode, gatewayReference } from "./provider";
import { createPayment } from "./create-payment";
import { cancelPayment, checkout, find, publicCheckout, reconcile, reconcileCallback, uuid } from "./payments";
import { loadOverview, reportFilters } from "./reports";
import { exportPayments } from "./payment-export";
import { startWorker } from "./worker";
import { requestWebhookResend } from "./webhook-delivery";
import { GatewayRateLimits } from "./rate-limits";
import { claimWebhookSecret, mcpWebhook } from "./mcp-webhooks";
import { configureAppWebhook, createApplication, revokeAppKey, rotateAppKey } from "./applications";
import { listWebhookHosts, changeWebhookHost } from "./webhook-hosts";
import { beginMfa, changeMfa, enableMfa, mfaStatus } from "./mfa";
import { createOwnerSession, currentOwnerSession, revokeOwnerSession } from "./owner-sessions";
import { auditLog, recentAudit } from "./audit";
import { telegramSettings, saveTelegram, testTelegram } from "./telegram";
const owner = (req: Request) => {
  if (
    !process.env.OWNER_TOKEN ||
    !equal(req.headers.authorization || "", `Bearer ${process.env.OWNER_TOKEN}`)
  )
    throw new UnauthorizedException();
};
const appKeyHash = (req: Request) =>
  hash(req.headers.authorization?.replace(/^Bearer /, "") || "");
async function appAuth(req: Request) {
  const { rows } = await db.query(
    "SELECT id FROM apps WHERE key_hash=$1 AND active=true AND deleted_at IS NULL",
    [appKeyHash(req)],
  );
  if (!rows[0]) throw new UnauthorizedException();
  return rows[0].id as string;
}

@Controller()
class GatewayController {
  @Post("admin/sessions") async createSession(
    @Req() req: Request,
    @Body() body: { credentialVersion?: unknown; code?: unknown },
  ) {
    owner(req);
    return createOwnerSession(body?.credentialVersion, body?.code);
  }
  @Get("admin/sessions/current") async session(@Req() req: Request) {
    owner(req);
    return currentOwnerSession(
      String(req.headers["x-owner-session"] || ""),
      String(req.headers["x-credential-version"] || ""),
      req.headers["x-require-owner-mfa"] === "true",
    );
  }
  @Post("admin/sessions/sandbox/:action") @HttpCode(200) async sandboxAccess(
    @Req() req: Request, @Param("action") action: string, @Body() body: Record<string, unknown>,
  ) {
    owner(req);
    if (process.env.NODE_ENV === "production") throw new NotFoundException();
    return sandboxSession(
      action, req.headers["x-credential-version"], req.headers["x-owner-session"], body,
    );
  }
  @Delete("admin/sessions/current") async deleteSession(@Req() req: Request) {
    owner(req);
    return revokeOwnerSession(String(req.headers["x-owner-session"] || ""));
  }
  @Get("health") async health() {
    await db.query("SELECT 1");
    return { status: "ok" };
  }
  @Get("admin/mfa") async mfa(@Req() req: Request) {
    owner(req);
    return mfaStatus();
  }
  @Post("admin/mfa/begin") @HttpCode(200) async mfaBegin(@Req() req: Request) {
    owner(req);
    return beginMfa();
  }
  @Post("admin/mfa/enable") @HttpCode(200) async mfaEnable(
    @Req() req: Request,
    @Body() body: { code?: unknown },
  ) {
    owner(req);
    return enableMfa(body?.code);
  }
  @Post("admin/mfa/disable") @HttpCode(200) async mfaDisable(
    @Req() req: Request,
    @Body() body: { code?: unknown },
  ) {
    owner(req);
    return changeMfa("disable", body?.code);
  }
  @Post("admin/mfa/recovery") @HttpCode(200) async mfaRecovery(
    @Req() req: Request,
    @Body() body: { code?: unknown },
  ) {
    owner(req);
    return changeMfa("recovery", body?.code);
  }
  @Get("admin/telegram") async telegram(@Req() req: Request) {
    owner(req);
    return telegramSettings();
  }
  @Post("admin/telegram") @HttpCode(200) async saveTelegramSettings(
    @Req() req: Request, @Body() body: Record<string, unknown>,
  ) {
    owner(req);
    return saveTelegram(body);
  }
  @Delete("admin/telegram") async disconnectTelegram(
    @Req() req: Request, @Body() body: Record<string, unknown>,
  ) {
    owner(req);
    return saveTelegram(body, true);
  }
  @Post("admin/telegram/test") @HttpCode(200) async sendTelegramTest(
    @Req() req: Request, @Body() body: Record<string, unknown>,
  ) {
    owner(req);
    return testTelegram(body?.version);
  }
  @Get("admin/audit") async audit(@Req() req: Request) {
    owner(req);
    return { entries: await recentAudit(100) };
  }
  // Internal lookup for the dashboard. Resolve the local ID before querying
  // any transactions. This endpoint is never exposed by the browser proxy.
  @Get("admin/app-directory") async appDirectory(@Req() req: Request) {
    owner(req);
    const { rows } = await db.query("SELECT id,name FROM apps WHERE deleted_at IS NULL");
    return { mode: providerMode(), apps: rows };
  }
  @Get("admin/overview") async overview(
    @Req() req: Request,
    @Query() query: Record<string, string>,
  ) {
    owner(req);
    return {
      ...await loadOverview(reportFilters(query)),
      configured: Boolean(
        process.env.MMPAY_SECRET_KEY &&
        process.env.MMPAY_APP_ID &&
        process.env.MMPAY_PUBLISHABLE_KEY &&
        process.env.MMPAY_API_BASE_URL &&
        process.env.PUBLIC_API_URL,
      ),
      mode: providerMode(),
    };
  }
  @Get("admin/payments/export") async exportPayments(
    @Req() req: Request,
    @Res() res: Response,
    @Query() query: Record<string, string>,
  ) {
    owner(req);
    return exportPayments(query, res);
  }
  @Get("admin/setup") async setup(@Req() req: Request) {
    owner(req);
    await db.query("SELECT 1");
    const {
      rows: [runtime],
    } = await db.query(
      "SELECT last_tick_at FROM gateway_runtime WHERE id='worker'",
    );
    const {
      rows: [callbacks],
    } = await db.query(
      "SELECT max(created_at) AS last_at FROM payment_events WHERE kind='callback.verified'",
    );
    return {
      database: true,
      worker: Boolean(
        runtime &&
        Date.now() - new Date(runtime.last_tick_at).getTime() < 120000,
      ),
      credentials: Boolean(
        process.env.MMPAY_APP_ID &&
        process.env.MMPAY_SECRET_KEY &&
        process.env.MMPAY_PUBLISHABLE_KEY &&
        process.env.MMPAY_API_BASE_URL,
      ),
      httpsCallback: publicHttpsOrigin(process.env.PUBLIC_API_URL),
      checkoutOrigin: publicHttpsOrigin(process.env.CHECKOUT_ORIGIN),
      webhookEncryption: Boolean(
        process.env.WEBHOOK_ENCRYPTION_KEY &&
        process.env.WEBHOOK_ENCRYPTION_KEY.length >= 32 &&
        !process.env.WEBHOOK_ENCRYPTION_KEY.startsWith("replace-"),
      ),
      lastVerifiedCallback: callbacks.last_at,
      mode: providerMode(),
      providerVerified: Boolean(callbacks.last_at),
    };
  }
  @Get("admin/payments/:id/events") async events(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    owner(req);
    await find(id);
    const [events, deliveries] = await Promise.all([
      db.query(
        "SELECT * FROM payment_events WHERE payment_id=$1 ORDER BY created_at DESC LIMIT 200",
        [id],
      ),
      db.query(
        `SELECT d.id,d.event_id,d.state,d.attempts,d.last_status,d.last_error,d.next_attempt_at,
          d.delivered_at,a.deleted_at IS NULL AS can_resend
         FROM webhook_deliveries d JOIN apps a ON a.id=d.app_id
         WHERE d.payment_id=$1 ORDER BY d.created_at DESC`,
        [id],
      ),
    ]);
    return { events: events.rows, deliveries: deliveries.rows };
  }
  @Post("admin/deliveries/:id/resend") @HttpCode(200) async resend(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    owner(req);
    return requestWebhookResend(uuid(id));
  }
  @Get("admin/mcp-tokens") async tokens(@Req() req: Request) {
    owner(req);
    return listMcpTokens();
  }
  @Post("admin/mcp-tokens") async issueToken(
    @Req() req: Request, @Body() body: { webhooks?: unknown },
  ) {
    owner(req);
    return issueMcpToken(body?.webhooks);
  }
  @Delete("admin/mcp-tokens/:id") async revokeToken(
    @Req() req: Request, @Param("id") id: string,
  ) {
    owner(req);
    return revokeMcpToken(uuid(id));
  }
  @Post("admin/apps/:id/claim-key") @HttpCode(200) async claim(
    @Req() req: Request, @Param("id") id: string,
  ) {
    owner(req);
    return claimAppKey(uuid(id));
  }
  @Post("admin/apps/:id/claim-webhook-secret") @HttpCode(200) async claimSigningSecret(
    @Req() req: Request, @Param("id") id: string,
  ) {
    owner(req);
    return claimWebhookSecret(uuid(id));
  }
  // Only the server-side MCP handler may call these internal routes.
  @Get("admin/mcp/access") async checkMcp(@Req() req: Request) {
    owner(req);
    const { environment, webhooks } = await mcpAccess(req.headers["x-byle-mcp-token"]);
    return { environment, webhooks };
  }
  @Post("admin/mcp/applications") async createWithMcp(
    @Req() req: Request, @Body() body: Record<string, unknown>,
  ) {
    owner(req);
    return createMcpApplication(req.headers["x-byle-mcp-token"], body);
  }
  @Post("admin/mcp/webhook-hosts") @HttpCode(200) async allowWithMcp(
    @Req() req: Request, @Body() body: Record<string, unknown>,
  ) {
    owner(req);
    return mcpWebhook(req.headers["x-byle-mcp-token"], "add", body);
  }
  @Post("admin/mcp/webhooks") @HttpCode(200) async configureWithMcp(
    @Req() req: Request, @Body() body: Record<string, unknown>,
  ) {
    owner(req);
    return mcpWebhook(req.headers["x-byle-mcp-token"], "configure", body);
  }
  @Post("admin/apps/:id/rotate-key") async rotate(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    owner(req);
    return rotateAppKey(uuid(id));
  }
  @Get("admin/webhook-hosts") async webhookHosts(@Req() req: Request) {
    owner(req);
    return listWebhookHosts();
  }
  @Post("admin/webhook-hosts") async addWebhookHost(
    @Req() req: Request,
    @Body() body: { hostname?: unknown },
  ) {
    owner(req);
    return changeWebhookHost("add", body?.hostname);
  }
  @Delete("admin/webhook-hosts") async removeWebhookHost(
    @Req() req: Request,
    @Body() body: { hostname?: unknown },
  ) {
    owner(req);
    return changeWebhookHost("remove", body?.hostname);
  }
  @Post("admin/apps/:id/webhook") async webhookConfig(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { url?: unknown },
  ) {
    owner(req);
    return configureAppWebhook(uuid(id), body?.url);
  }
  @Get("public/checkout/:token") async publicCheckout(
    @Param("token") token: string,
  ) {
    return { ...await publicCheckout(token), mode: providerMode() };
  }
  @Post("admin/apps") async createApp(
    @Req() req: Request,
    @Body() body: { name?: unknown },
  ) {
    owner(req);
    return createApplication(body?.name);
  }
  @Delete("admin/apps/:id") async removeApp(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: unknown },
  ) {
    owner(req);
    return deleteApp(uuid(id), body?.name);
  }
  @Delete("admin/apps/:id/key") async revoke(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    owner(req);
    return revokeAppKey(uuid(id));
  }
  @Post("v1/payments") async createPayment(
    @Req() req: Request,
    @Body() body: Record<string, unknown>,
  ) {
    const appId = await appAuth(req);
    return createPayment(appId, appKeyHash(req), body);
  }
  @Get("v1/payments/:id") async getPayment(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    return checkout(await find(id, await appAuth(req)));
  }
  @Post("v1/payments/:id/refresh") @HttpCode(200) async refresh(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    return checkout(await reconcile(id, await appAuth(req)));
  }
  @Post("v1/payments/:id/cancel") @HttpCode(200) async cancel(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    return checkout(await cancelPayment(id, await appAuth(req)));
  }
  @Get("admin/payments/:id/current") async currentPayment(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    owner(req);
    return checkout(await find(id));
  }
  @Post("admin/payments/:id/refresh") @HttpCode(200) async adminRefresh(
    @Req() req: Request,
    @Param("id") id: string,
  ) {
    owner(req);
    await auditLog("payment.manual_refresh", { paymentId: id });
    return checkout(await reconcile(id));
  }
  @Post("webhooks/mmpay") @HttpCode(200) async callback(
    @Req() req: RawBodyRequest<Request>,
    @Body() body: { orderId?: string },
  ) {
    // Never trust callback status: retrieve the authoritative record through the signed provider API.
    if (typeof body?.orderId !== "string")
      throw new BadRequestException("Missing orderId");
    const id = gatewayReference(body.orderId);
    if (
      !req.rawBody ||
      !verifyCallback(
        req.rawBody.toString("utf8"),
        String(req.headers["x-mmpay-nonce"] || ""),
        String(req.headers["x-mmpay-signature"] || ""),
        process.env.MMPAY_SECRET_KEY || "",
      )
    )
      throw new UnauthorizedException("Invalid provider signature");
    await reconcileCallback(id);
    return { received: true };
  }
}
@Module({ controllers: [GatewayController] })
class AppModule {}
async function bootstrap() {
  if (
    !process.env.DATABASE_URL ||
    !process.env.OWNER_TOKEN ||
    process.env.OWNER_TOKEN.length < 32 ||
    process.env.OWNER_TOKEN.startsWith("replace-")
  )
    throw new Error(
      "Set DATABASE_URL and a random OWNER_TOKEN of at least 32 characters",
    );
  const app = await NestFactory.create(AppModule, { rawBody: true });
  app.enableShutdownHooks();
  if (process.env.WORKER_ENABLED !== "false") {
    const stop = startWorker();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }
  // shortcut: one API process uses local rate buckets; use a shared limiter before adding replicas.
  const limits = new GatewayRateLimits();
  app.getHttpAdapter().getInstance().set("trust proxy", 1);
  app.use((req: Request, res: Response, next: () => void) => {
    if (req.path.startsWith("/admin/")) res.setHeader("Cache-Control", "no-store");
    if (req.path === "/health") {
      next();
      return;
    }
    const retryAfter = limits.retryAfter(req.method, req.path, req.ip || "unknown");
    if (retryAfter) {
      res.setHeader("Retry-After", String(retryAfter));
      res.setHeader("Cache-Control", "no-store");
      res
        .status(429)
        .json({ statusCode: 429, message: "Too many requests; retry later" });
      return;
    }
    next();
  });
  await app.listen(
    Number(process.env.PORT || 4000),
    process.env.API_BIND_ADDRESS || "127.0.0.1",
  );
}
bootstrap().catch(() => {
  console.error("API startup failed. Check configuration and port.");
  process.exitCode = 1;
});
