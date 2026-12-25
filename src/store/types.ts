/** A market found on a chain's vault. Token names and symbols are read once; reserves are refreshed by the indexer. Amounts are decimal strings. */
export interface MarketRow {
  chainId: number;
  poolId: string;
  vault: string;
  token0: string;
  token1: string;
  symbol0: string;
  name0: string;
  decimals0: number;
  symbol1: string;
  name1: string;
  decimals1: number;
  creator: string;
  createdBlock: number;
  createdTx: string;
  reserve0: string;
  reserve1: string;
  totalShares: string;
  createdAt: number;
  updatedAt: number;
}

/** A signed order kept so it survives a restart: open until it is executed, cancelled or past its deadline, then kept as history. */
export interface OrderRow {
  id: string;
  chainId: number;
  vault: string;
  account: string;
  nonce: string;
  deadline: number;
  status: string;
  settledAt: number | null;
  createdAt: number;
  record: unknown;
}

export interface Store {
  init(): Promise<void>;
  close(): Promise<void>;

  /** Inserts or replaces a market, keyed by chain and pool id. */
  upsertMarket(row: MarketRow): Promise<void>;
  listMarkets(chainId?: number): Promise<MarketRow[]>;
  /** Where the market indexer stopped reading a chain, as a block number. */
  getIndexCursor(key: string): Promise<number | null>;
  setIndexCursor(key: string, block: number): Promise<void>;

  /** Inserts or updates an order by id. */
  saveOrder(row: OrderRow): Promise<void>;
  /** Orders still open or settled, whose deadline is at or after `minDeadline` (unix seconds). */
  loadOrders(minDeadline: number): Promise<OrderRow[]>;
  /** Drops orders whose deadline is before `deadline`. */
  deleteOrdersBefore(deadline: number): Promise<void>;

  /** Small named values: the running counters and the last stats snapshot. */
  getKv(key: string): Promise<string | null>;
  setKv(key: string, value: string): Promise<void>;
  /** Adds to a whole-number value kept under `key` (it starts at zero) and returns the new total. */
  addKv(key: string, n: number): Promise<number>;
}
