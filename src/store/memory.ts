import type { MarketRow, Store, OrderRow } from "./types";

/** In-memory store for tests and throwaway deployments. State is lost on restart. */
export class MemoryStore implements Store {
  private markets = new Map<string, MarketRow>();
  private cursors = new Map<string, number>();
  private orders = new Map<string, OrderRow>();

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

  async saveOrder(row: OrderRow) {
    this.orders.set(row.id, structuredClone(row));
  }

  async loadOrders(minDeadline: number) {
    return [...this.orders.values()].filter((o) => o.deadline >= minDeadline).map((o) => structuredClone(o));
  }

  async deleteOrdersBefore(deadline: number) {
    for (const [id, o] of this.orders) if (o.deadline < deadline) this.orders.delete(id);
  }
}
