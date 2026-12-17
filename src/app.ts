import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Deps } from "./deps";
import { ApiError, badRequest } from "./errors";
import { originGuard, rateLimit } from "./http/security";
import { OrderBook } from "./services/orders";
import { LedgerMirror, starknetPoster } from "./services/ledgerMirror";
import { PoolService } from "./services/pools";
import { PrivacyService, SESSION_COOKIE } from "./services/privacy";
import { kyberQuote, parseQuoteRequest, zeroXQuoteFor } from "./services/quotes";
import { RelayerRegistry } from "./services/relayers";
import { RpcProxy } from "./services/rpcProxy";
import { SwapRoute } from "./services/swapRoute";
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
  const pools = new PoolService(deps);
  const swapRoute = new SwapRoute(deps);
  const privacy = new PrivacyService(deps);
  const orderBook = new OrderBook({
    config,
    now: deps.now,
    orderChains: config.ORDER_CHAIN_IDS.split(",").map((v) => Number(v.trim())).filter((v) => Number.isInteger(v) && v > 0),
    vault: config.VAULT_ADDRESS as `0x${string}` | undefined,
  });

  const relayers = new RelayerRegistry({ now: deps.now });

  const mirror = new LedgerMirror({
    poster: starknetPoster(config),
    now: deps.now,
    perHour: config.LEDGER_MIRROR_PER_HOUR,
    perAccountPerHour: config.LEDGER_MIRROR_PER_ACCOUNT_PER_HOUR,
    log: (m) => console.log(m),
  });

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


  api.post("/kyber/quote", ...quoteGuard, smallBody, async (c) => c.json(await kyberQuote(deps, parseQuoteRequest(await jsonBody(c)))));
  api.post("/zero-x/quote", ...quoteGuard, smallBody, async (c) => c.json(await zeroXQuoteFor(deps, parseQuoteRequest(await jsonBody(c)))));
  api.post("/solana/quote", ...quoteGuard, smallBody, async (c) => c.json(await solanaQuote(deps, parseSolanaQuoteRequest(await jsonBody(c)))));

  // Private route: server-side proxy to a third-party exchange. No request data is stored or logged.
  api.get("/swap-route/status", ...readGuard, (c) => c.json({ configured: swapRoute.configured }));
  api.get("/swap-route/currencies", ...quoteGuard, async (c) => c.json(await swapRoute.currencies()));
  api.post("/swap-route/range", ...quoteGuard, smallBody, async (c) => c.json(await swapRoute.range(await jsonBody(c))));
  api.post("/swap-route/estimate", ...quoteGuard, smallBody, async (c) => c.json(await swapRoute.estimate(await jsonBody(c))));
  api.post("/swap-route/exchanges", ...quoteGuard, smallBody, async (c) => c.json(await swapRoute.createExchange(await jsonBody(c)), 201));
  api.put("/swap-route/exchanges/:id/confirm", ...quoteGuard, smallBody, async (c) =>
    c.json(await swapRoute.confirm(c.req.param("id"), await jsonBody(c))),
  );
  api.get("/swap-route/exchanges/:id", ...quoteGuard, async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await swapRoute.state(c.req.param("id")));
  });

  api.get("/pools/:poolId/asset-registrations", ...quoteGuard, async (c) => c.json(await pools.read(c.req.param("poolId"))));
  api.post("/pools/:poolId/asset-registrations", ...quoteGuard, smallBody, async (c) =>
    c.json(await pools.register(c.req.param("poolId"), await jsonBody(c))),
  );

  // Signed-order feed for relayers. Orders are public, short-lived and carry no custody.
  api.post("/orders", ...quoteGuard, smallBody, async (c) => {
    const record = orderBook.submit(await jsonBody(c));
    mirror.enqueue(record);
    return c.json(record, 201);
  });
  // Markets of the vault, kept in the database so the app does not read logs from an RPC on every visit.
  api.get("/markets", ...readGuard, async (c) => {
    const raw = c.req.query("chainId");
    const chainId = raw === undefined ? undefined : Number(raw);
    if (chainId !== undefined && (!Number.isInteger(chainId) || chainId <= 0)) throw badRequest("chainId must be a positive integer.");
    c.header("Cache-Control", "public, max-age=10");
    // Pool sizes are left out on purpose: the list shows which markets exist, and only a pool's own liquidity providers see its numbers in the app.
    const markets = deps.markets ? await deps.markets.list(chainId) : [];
    return c.json({ markets: markets.map(({ reserve0: _r0, reserve1: _r1, totalShares: _ts, ...open }) => open) });
  });
  api.post("/markets/report", ...quoteGuard, smallBody, async (c) => {
    const body = (await jsonBody(c)) as { chainId?: unknown; txHash?: unknown };
    if (!deps.markets) return c.json({ saved: 0 });
    if (typeof body.chainId !== "number" || typeof body.txHash !== "string") throw badRequest("chainId and txHash are required.");
    return c.json({ saved: await deps.markets.report(body.chainId, body.txHash) });
  });
  api.get("/orders-mirror", ...readGuard, (c) => c.json({ enabled: mirror.enabled }));
  api.get("/orders", ...readGuard, (c) => {
    const chainId = Number(c.req.query("chainId"));
    if (!Number.isInteger(chainId) || chainId <= 0) throw badRequest("chainId is required.");
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 100) || 100));
    return c.json({ orders: orderBook.list(chainId, c.req.query("vault"), limit) });
  });
  api.get("/orders/:id", ...readGuard, (c) => c.json(orderBook.get(c.req.param("id"))));
  // Which relayers are online right now. Heartbeats are signed with the relayer key.
  api.post("/relayers/heartbeat", ...quoteGuard, smallBody, async (c) => c.json(await relayers.heartbeat(await jsonBody(c))));
  api.get("/relayers", ...readGuard, (c) => {
    const raw = c.req.query("chainId");
    const chainId = raw === undefined ? undefined : Number(raw);
    if (chainId !== undefined && (!Number.isInteger(chainId) || chainId <= 0)) throw badRequest("chainId must be a positive integer.");
    c.header("Cache-Control", "no-store");
    return c.json({ relayers: relayers.ready(chainId) });
  });
  api.post("/orders/:id/tx", ...quoteGuard, smallBody, async (c) => {
    const body = (await jsonBody(c)) as { txHash?: unknown };
    return c.json(orderBook.reportTx(c.req.param("id"), body?.txHash));
  });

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
