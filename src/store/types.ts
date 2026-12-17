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

export interface Store {
  init(): Promise<void>;
  close(): Promise<void>;

  /** Inserts or replaces a market, keyed by chain and pool id. */
  upsertMarket(row: MarketRow): Promise<void>;
  listMarkets(chainId?: number): Promise<MarketRow[]>;
  /** Where the market indexer stopped reading a chain, as a block number. */
  getIndexCursor(key: string): Promise<number | null>;
  setIndexCursor(key: string, block: number): Promise<void>;
}
