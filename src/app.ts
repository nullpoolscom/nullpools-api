import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Deps } from "./deps";
import { ApiError, badRequest } from "./errors";
import { originGuard, rateLimit } from "./http/security";
import { LayerZeroScan } from "./services/layerzero";
import { PoolService } from "./services/pools";
import { PrivacyService, SESSION_COOKIE } from "./services/privacy";
import { kyberQuote, parseQuoteRequest, zeroXQuoteFor } from "./services/quotes";
import { RpcProxy } from "./services/rpcProxy";
import { parseSolanaQuoteRequest, solanaQuote } from "./services/solana";

async function jsonBody(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw badRequest("The request body must be valid JSON.");
  }
}

export function createApp(deps: Deps) {
  const { config, limiter } = deps;
  const rpc = new RpcProxy(deps);
  const layerzero = new LayerZeroScan(deps);
  const pools = new PoolService(deps);
  const privacy = new PrivacyService(deps);

  const api = new Hono();
  const smallBody = bodyLimit({
    maxSize: 64 * 1024,
    onError: () => {
      throw badRequest("The request body is too large.");
    },
  });
  const rpcGuard = [
    originGuard(config, "Request origin is not trusted.", false),
    rateLimit(limiter, config, "rpc", config.RPC_RATE_LIMIT_PER_MINUTE, "RPC request limit exceeded."),
  ] as const;
  const quoteGuard = [
    originGuard(config, "Request origin is not trusted.", false),
    rateLimit(limiter, config, "quote", config.QUOTE_RATE_LIMIT_PER_MINUTE, "Quote request limit exceeded."),
  ] as const;
  const authGuard = [
    originGuard(config, "Request origin is not allowed.", true),
    rateLimit(limiter, config, "auth", config.AUTH_RATE_LIMIT_PER_MINUTE, "Too many authorization requests."),
  ] as const;
  const readGuard = [originGuard(config, "Request origin is not allowed.", false)] as const;

  api.get("/healthz", (c) => c.json({ status: "ok" }));

  api.post("/robinhood-rpc", ...rpcGuard, smallBody, async (c) => c.json(await rpc.robinhood(await jsonBody(c))));
  api.post("/starknet-rpc", ...rpcGuard, smallBody, async (c) => c.json(await rpc.starknet(await jsonBody(c))));

  api.get("/layerzero/messages/tx/:txHash", ...rpcGuard, async (c) => c.json(await layerzero.messagesForTransaction(c.req.param("txHash"))));

  api.post("/kyber/quote", ...quoteGuard, smallBody, async (c) => c.json(await kyberQuote(deps, parseQuoteRequest(await jsonBody(c)))));
  api.post("/zero-x/quote", ...quoteGuard, smallBody, async (c) => c.json(await zeroXQuoteFor(deps, parseQuoteRequest(await jsonBody(c)))));
  api.post("/solana/quote", ...quoteGuard, smallBody, async (c) => c.json(await solanaQuote(deps, parseSolanaQuoteRequest(await jsonBody(c)))));

  api.get("/pools/:poolId/asset-registrations", ...quoteGuard, async (c) => c.json(await pools.read(c.req.param("poolId"))));
  api.post("/pools/:poolId/asset-registrations", ...quoteGuard, smallBody, async (c) =>
    c.json(await pools.register(c.req.param("poolId"), await jsonBody(c))),
  );

  api.post("/privacy-accounts/challenges", ...authGuard, smallBody, async (c) =>
    c.json(await privacy.createChallenge(await jsonBody(c)), 201),
  );
  api.post("/privacy-accounts/authorize", ...authGuard, smallBody, async (c) => {
    const { token, account, maxAge } = await privacy.authorize(await jsonBody(c));
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      secure: config.NODE_ENV === "production",
      sameSite: "Lax",
      path: "/",
      maxAge,
    });
    c.header("Cache-Control", "no-store");
    return c.json(account);
  });
  api.get("/privacy-accounts/me", ...readGuard, async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await privacy.me(getCookie(c, SESSION_COOKIE)));
  });
  api.get("/privacy-accounts/settlements/:operationId", ...readGuard, async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await privacy.settlement(getCookie(c, SESSION_COOKIE), c.req.param("operationId")));
  });
  api.post("/privacy-accounts/settlements/:operationId/strk20-credit", ...authGuard, smallBody, async (c) => {
    const job = await privacy.submitCredit(getCookie(c, SESSION_COOKIE), c.req.param("operationId"), await jsonBody(c));
    return c.json(
      {
        operationId: job.operationId,
        status: job.status,
        walletTransactionHash: job.walletTransactionHash,
        confirmationTransactionHash: job.confirmationTransactionHash,
      },
      202,
    );
  });
  api.post("/privacy-accounts/logout", originGuard(config, "Request origin is not allowed.", true), async (c) => {
    await privacy.logout(getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.body(null, 204);
  });

  const app = new Hono();
  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
  });
  // The web app proxies /api/* to this service; direct calls (health checks) use the bare paths.
  app.route("/api", api);
  app.route("/", api);

  app.notFound((c) => c.json({ error: "Not found." }, 404));
  app.onError((error, c) => {
    if (error instanceof ApiError) {
      if (error.retryAfter !== undefined) c.header("Retry-After", String(error.retryAfter));
      return c.json({ error: error.message }, error.status);
    }
    console.error("unhandled error:", error instanceof Error ? error.message : error);
    return c.json({ error: "Internal server error." }, 500);
  });
  return app;
}
