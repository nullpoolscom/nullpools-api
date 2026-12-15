import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { ViemEvmChain } from "./chain/evm";
import { RpcStarknetChain } from "./chain/starknet";
import { loadConfig } from "./config";
import type { Deps } from "./deps";
import { RateLimiter } from "./http/security";
import { CreditWorker } from "./services/creditWorker";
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
  clearInterval(sweep);
  server.close();
  await store.close().catch(() => undefined);
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
