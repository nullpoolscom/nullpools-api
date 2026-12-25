import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { loadConfig } from "./config";
import type { Deps } from "./deps";
import { RateLimiter } from "./http/security";
import { LedgerIndexer, starknetRpcOver } from "./services/ledgerIndexer";
import { indexedChains, MarketIndex } from "./services/marketIndex";
import { nonceReaderFor, OrderSettler } from "./services/orderSettler";
import { OrderBook } from "./services/orders";
import { StatsService } from "./services/stats";
import { MemoryStore } from "./store/memory";
import { PostgresStore } from "./store/postgres";
import type { Store } from "./store/types";

const config = loadConfig();

let store: Store;
if (config.DATABASE_URL) {
  store = new PostgresStore(config.DATABASE_URL);
} else {
  console.warn("DATABASE_URL is not set: using the in-memory store. The market index is lost on restart.");
  store = new MemoryStore();
}
await store.init();

const deps: Deps = {
  config,
  store,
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

// Orders live in the database, so a restart keeps them. The ledger on Starknet is read once here instead of by every browser.
const orderChains = config.ORDER_CHAIN_IDS.split(",").map((v) => Number(v.trim())).filter((v) => Number.isInteger(v) && v > 0);
const orderBook = new OrderBook({ config, now: Date.now, orderChains, vault: config.VAULT_ADDRESS as `0x${string}` | undefined, store, log: (m) => console.log(m) });
console.log(`order book: ${await orderBook.restore()} order(s) restored from the database`);
deps.orderBook = orderBook;
const stats = new StatsService({
  store, fetch, now: Date.now, tally: () => orderBook.tally(),
  refreshReserves: deps.markets ? () => deps.markets!.refreshReserves() : undefined,
  log: (m) => console.log(m),
});
await stats.init();
deps.stats = stats;
const pruneTimer = setInterval(() => void orderBook.prune(), 6 * 3600_000);
let indexer: LedgerIndexer | undefined;
if (config.LEDGER_ADDRESS && config.LEDGER_INDEX) {
  indexer = new LedgerIndexer({
    rpc: starknetRpcOver(fetch, config.STARKNET_RPC_URL), ledger: config.LEDGER_ADDRESS, book: orderBook, store,
    lookbackBlocks: config.LEDGER_LOOKBACK_BLOCKS, log: (m) => console.log(m),
  });
  indexer.start();
}
const rpcByChain = Object.fromEntries(indexedChains(orderChains, process.env, config.ROBINHOOD_RPC_URL).map((c) => [c.chainId, c.rpcUrl]));
const settler = new OrderSettler({ book: orderBook, read: nonceReaderFor(rpcByChain), now: Date.now, log: (m) => console.log(m) });
settler.start();
stats.start();

const server = serve({ fetch: createApp(deps).fetch, port: config.PORT, hostname: "0.0.0.0" }, (info) => {
  console.log(`nullpools-api listening on :${info.port}`);
});

async function shutdown() {
  deps.markets?.stop();
  indexer?.stop();
  settler.stop();
  stats.stop();
  clearInterval(pruneTimer);
  server.close();
  await store.close().catch(() => undefined);
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
