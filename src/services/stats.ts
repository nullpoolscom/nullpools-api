import { fetchUsdPrices, priceAddress } from "../lib/prices";
import type { MarketRow, Store } from "../store/types";

export interface StatsSnapshot {
  /** Value of every pool's reserves in USD, from the prices DexScreener trusts. A token without a trusted price counts as zero. */
  tvlUsd: number;
  pools: number;
  /** Orders that have entered the feed, since the counters started. */
  feed: number;
  /** Orders a relayer has executed. */
  relayed: number;
  /** Orders that reached the Starknet ledger. */
  posted: number;
  updatedAt: number;
}

const EMPTY: StatsSnapshot = { tvlUsd: 0, pools: 0, feed: 0, relayed: 0, posted: 0, updatedAt: 0 };
const SNAPSHOT_KEY = "stats:snapshot";
const FIVE_MIN_MS = 5 * 60_000;

export interface StatsOptions {
  store: Store;
  fetch: typeof fetch;
  now: () => number;
  /** Re-reads every pool's reserves into the database. Absent when no market index runs. */
  refreshReserves?: () => Promise<void>;
  /** What the order book holds now, to start the running totals the first time. */
  tally?: () => { total: number; executed: number; fromLedger: number };
  intervalMs?: number;
  log?: (m: string) => void;
}

const units = (raw: string, decimals: number): number => { const n = Number(raw) / 10 ** decimals; return Number.isFinite(n) ? n : 0; };

/**
 * Keeps the numbers shown on the landing page in the database and refreshes them every few minutes.
 * Visitors read the last snapshot from the API: no request of theirs reaches a chain RPC or a price service.
 */
export class StatsService {
  private last: StatsSnapshot | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** The last price seen for a token, kept so a price service that is down does not drop the total to zero. */
  private readonly prices = new Map<string, number>();

  constructor(private readonly o: StatsOptions) {}

  /** Starts the running totals from what the order book holds, once. Call before the API takes requests. */
  async init(): Promise<void> {
    const t = this.o.tally?.();
    if (!t) return;
    const start: [string, number][] = [["count:feed", t.total], ["count:relayed", t.executed], ["count:posted", t.fromLedger]];
    for (const [key, value] of start) if ((await this.o.store.getKv(key)) === null) await this.o.store.setKv(key, String(value));
  }

  start(): void {
    if (this.timer) return;
    void this.cycle();
    this.timer = setInterval(() => void this.cycle(), this.o.intervalMs ?? FIVE_MIN_MS);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async cycle(): Promise<StatsSnapshot | null> {
    if (this.running) return null;
    this.running = true;
    try {
      await this.o.refreshReserves?.().catch((e) => this.o.log?.(`stats: reserves not refreshed: ${(e as Error).message.split("\n")[0]}`));
      const markets = await this.o.store.listMarkets();
      await this.updatePrices(markets);
      const count = async (k: string) => Number((await this.o.store.getKv(`count:${k}`)) ?? 0) || 0;
      const snap: StatsSnapshot = {
        tvlUsd: this.tvl(markets), pools: markets.length,
        feed: await count("feed"), relayed: await count("relayed"), posted: await count("posted"),
        updatedAt: Math.floor(this.o.now() / 1000),
      };
      await this.o.store.setKv(SNAPSHOT_KEY, JSON.stringify(snap));
      this.last = snap;
      return snap;
    } catch (e) {
      this.o.log?.(`stats: ${(e as Error).message.split("\n")[0]}`);
      return null;
    } finally { this.running = false; }
  }

  private async updatePrices(markets: MarketRow[]): Promise<void> {
    const byChain = new Map<number, Set<string>>();
    for (const m of markets) for (const t of [m.token0, m.token1]) {
      const a = priceAddress(m.chainId, t);
      if (a) (byChain.get(m.chainId) ?? byChain.set(m.chainId, new Set()).get(m.chainId)!).add(a.toLowerCase());
    }
    for (const [chainId, set] of byChain) {
      try {
        const found = await fetchUsdPrices(this.o.fetch, chainId, [...set]);
        for (const [a, p] of found) this.prices.set(`${chainId}:${a}`, p);
      } catch (e) { this.o.log?.(`stats: prices for chain ${chainId} not updated: ${(e as Error).message}`); }
    }
  }

  private tvl(markets: MarketRow[]): number {
    let total = 0;
    for (const m of markets) {
      const sides: [string, string, number][] = [[m.token0, m.reserve0, m.decimals0], [m.token1, m.reserve1, m.decimals1]];
      for (const [token, reserve, decimals] of sides) {
        const a = priceAddress(m.chainId, token);
        const p = a ? this.prices.get(`${m.chainId}:${a.toLowerCase()}`) : undefined;
        if (p) total += units(reserve, decimals) * p;
      }
    }
    return Math.round(total * 100) / 100;
  }

  /** The last numbers, from memory or from the database after a restart. Never touches a chain or a price service. */
  async snapshot(): Promise<StatsSnapshot> {
    if (this.last) return this.last;
    const raw = await this.o.store.getKv(SNAPSHOT_KEY);
    if (raw) { try { this.last = { ...EMPTY, ...(JSON.parse(raw) as Partial<StatsSnapshot>) }; return this.last; } catch { /* fall through */ } }
    return EMPTY;
  }
}
