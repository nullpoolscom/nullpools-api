import type { Config } from "./config";
import type { RateLimiter } from "./http/security";
import type { MarketIndex } from "./services/marketIndex";
import type { OrderBook } from "./services/orders";
import type { StatsService } from "./services/stats";
import type { Store } from "./store/types";

export interface Deps {
  config: Config;
  store: Store;
  limiter: RateLimiter;
  fetch: typeof fetch;
  /** Database index of the vault's markets. Absent when no vault address is configured. */
  markets?: MarketIndex;
  /** The order book. Built by the server entry with the database behind it; the app makes an in-memory one when absent. */
  orderBook?: OrderBook;
  /** Landing-page numbers, refreshed on a timer and read from the database. */
  stats?: StatsService;
  /** Milliseconds since the epoch; injectable for tests. */
  now: () => number;
}

export const unixSeconds = (deps: Pick<Deps, "now">) => Math.floor(deps.now() / 1000);
