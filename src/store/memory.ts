import type { MarketRow, Store } from "./types";

/** In-memory store for tests and throwaway deployments. State is lost on restart. */
export class MemoryStore implements Store {
  private markets = new Map<string, MarketRow>();
  private cursors = new Map<string, number>();

  async init() {}
  async close() {}

  async upsertMarket(row: MarketRow) {
    this.markets.set(`${row.chainId}:${row.poolId.toLowerCase()}`, { ...row, poolId: row.poolId.toLowerCase() });
  }

  async listMarkets(chainId?: number) {
    return [...this.markets.values()].filter((m) => chainId === undefined || m.chainId === chainId).map((m) => ({ ...m }));
  }

  async getIndexCursor(key: string) {
    return this.cursors.get(key) ?? null;
  }

  async setIndexCursor(key: string, block: number) {
    this.cursors.set(key, block);
  }
}
