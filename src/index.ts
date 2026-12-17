import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { ViemEvmChain } from "./chain/evm";
import { RpcStarknetChain } from "./chain/starknet";
import { loadConfig } from "./config";
import type { Deps } from "./deps";
import { RateLimiter } from "./http/security";
import { CreditWorker } from "./services/creditWorker";
import { indexedChains, MarketIndex } from "./services/marketIndex";
import { MemoryStore } from "./store/memory";
import { PostgresStore } from "./store/postgres";
import type { Store } from "./store/types";

const config = loadConfig();

let store: Store;
if (config.DATABASE_URL) {
  store = new PostgresStore(config.DATABASE_URL);
} else {
  console.warn("DATABASE_URL is not set: using the in-memory store. Accounts and sessions are lost on restart.");
  store = new MemoryStore();
}
await store.init();

const deps: Deps = {
  config,
  store,
  evm: new ViemEvmChain(config),
  starknet: new RpcStarknetChain(config),
  limiter: new RateLimiter(),
  fetch,
  now: Date.now,
};

if (config.VAULT_ADDRESS && config.MARKET_INDEX) {
  const orderChains = config.ORDER_CHAIN_IDS.split(",").map((v) => Number(v.trim())).filter((v) => Number.isInteger(v) && v > 0);
  deps.markets = new MarketIndex({
    store,
    vault: config.VAULT_ADDRESS as `0x${string}`,
    chains: indexedChains(orderChains, process.env, config.ROBINHOOD_RPC_URL),
    now: Date.now,
    fromBlock: (id) => { const raw = process.env[`VAULT_FROM_BLOCK_${id}`]; return raw && /^\d+$/.test(raw) ? Number(raw) : undefined; },
    log: (m) => console.log(m),
  });
  deps.markets.start();
}

const worker = new CreditWorker(deps);
worker.start();

const sweep = setInterval(() => {
  store.deleteExpired(Math.floor(Date.now() / 1000)).catch((error) => console.error("sweep failed:", error instanceof Error ? error.message : error));
}, 10 * 60_000);
sweep.unref();

const server = serve({ fetch: createApp(deps).fetch, port: config.PORT, hostname: "0.0.0.0" }, (info) => {
  console.log(`nullpools-api listening on :${info.port}`);
});

async function shutdown() {
  worker.stop();
  deps.markets?.stop();
  clearInterval(sweep);
  server.close();
  await store.close().catch(() => undefined);
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
