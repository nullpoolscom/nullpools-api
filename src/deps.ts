import type { Config } from "./config";
import type { EvmChain } from "./chain/evm";
import type { StarknetChain } from "./chain/starknet";
import type { RateLimiter } from "./http/security";
import type { Store } from "./store/types";

export interface Deps {
  config: Config;
  store: Store;
  evm: EvmChain;
  starknet: StarknetChain;
  limiter: RateLimiter;
  fetch: typeof fetch;
  /** Milliseconds since the epoch; injectable for tests. */
  now: () => number;
}

export const unixSeconds = (deps: Pick<Deps, "now">) => Math.floor(deps.now() / 1000);
