import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address, Hex } from "viem";
import { MarketIndex, type IndexedChain, type MarketReader } from "../src/services/marketIndex";
import { StatsService } from "../src/services/stats";
import { MemoryStore } from "../src/store/memory";
import type { MarketRow } from "../src/store/types";
import { harness, ORIGIN } from "./helpers";

const VAULT = "0xC33f5be802489609fFeeB08A7d983303e3700000" as Address;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NATIVE = "0x0000000000000000000000000000000000000000";
const WETH_BASE = "0x4200000000000000000000000000000000000006";
const chain: IndexedChain = { chainId: 8453, name: "Base", nativeSymbol: "ETH", nativeName: "Ether", rpcUrl: "http://x" };

const market = (over: Partial<MarketRow> = {}): MarketRow => ({
  chainId: 8453, poolId: `0x${"11".repeat(32)}`, vault: VAULT, token0: NATIVE, token1: USDC,
  symbol0: "ETH", name0: "Ether", decimals0: 18, symbol1: "USDC", name1: "USD Coin", decimals1: 6,
  creator: `0x${"22".repeat(32)}`, createdBlock: 1, createdTx: `0x${"33".repeat(32)}`,
  reserve0: (2n * 10n ** 18n).toString(), reserve1: (3_000n * 10n ** 6n).toString(), totalShares: "1",
  createdAt: 1, updatedAt: 1, ...over,
});

const pairs = [
  { baseToken: { address: WETH_BASE }, quoteToken: { address: USDC }, priceUsd: "2000", priceNative: "2000", liquidity: { usd: 900_000 } },
  { baseToken: { address: USDC }, quoteToken: { address: WETH_BASE }, priceUsd: "1", priceNative: "0.0005", liquidity: { usd: 900_000 } },
];
const dex = (log: string[]) => (async (url: string | URL | Request) => { log.push(String(url)); return new Response(JSON.stringify(pairs), { status: 200 }); }) as typeof fetch;

test("TVL values both sides of every pool in USD, using the wrapped coin for the native one", async () => {
  const store = new MemoryStore();
  await store.upsertMarket(market());
  const urls: string[] = [];
  const stats = new StatsService({ store, fetch: dex(urls), now: () => 5_000_000 });
  const snap = (await stats.cycle())!;
  assert.equal(snap.tvlUsd, 2 * 2000 + 3000); // 2 ETH at $2000 plus 3000 USDC at $1
  assert.equal(snap.pools, 1);
  assert.ok(urls[0]!.includes("/tokens/v1/base/"));
});

test("a token without a trusted price counts as zero, and a price outage keeps the last prices", async () => {
  const store = new MemoryStore();
  await store.upsertMarket(market());
  let down = false;
  const f = (async () => down ? new Response("x", { status: 500 }) : new Response(JSON.stringify(pairs), { status: 200 })) as typeof fetch;
  const stats = new StatsService({ store, fetch: f, now: () => 1 });
  assert.equal((await stats.cycle())!.tvlUsd, 7000);
  down = true;
  assert.equal((await stats.cycle())!.tvlUsd, 7000);
  const thin = new StatsService({ store, fetch: (async () => new Response(JSON.stringify([{ ...pairs[0]!, liquidity: { usd: 100 } }]), { status: 200 })) as typeof fetch, now: () => 1 });
  assert.equal((await thin.cycle())!.tvlUsd, 0);
});

test("the running totals start from the book once and then only grow", async () => {
  const store = new MemoryStore();
  const stats = new StatsService({ store, fetch: dex([]), now: () => 1, tally: () => ({ total: 12, executed: 5, fromLedger: 2 }) });
  await stats.init();
  await store.addKv("count:feed", 1);
  await stats.init(); // a second start does not reset them
  const s = (await stats.cycle())!;
  assert.deepEqual([s.feed, s.relayed, s.posted], [13, 5, 2]);
});

test("refreshReserves writes new pool sizes into the database", async () => {
  const store = new MemoryStore();
  await store.upsertMarket(market());
  const reader = { hasCode: async () => true, pool: async () => ({ reserve0: 10n, reserve1: 20n, totalShares: 3n }) } as unknown as MarketReader;
  const idx = new MarketIndex({ store, vault: VAULT, chains: [chain], reader: () => reader, now: () => 9_000_000 });
  await idx.refreshReserves();
  const row = (await store.listMarkets())[0]!;
  assert.deepEqual([row.reserve0, row.reserve1, row.totalShares, row.updatedAt], ["10", "20", "3", 9000]);
});

test("GET /stats serves the stored snapshot and makes no outside request", async () => {
  const h = harness();
  await h.store.upsertMarket(market());
  const urls: string[] = [];
  const stats = new StatsService({ store: h.store, fetch: dex(urls), now: () => 1 });
  await stats.cycle();
  const before = urls.length;
  h.deps.stats = stats;
  const res = await h.app.request("/stats", { headers: { origin: ORIGIN } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { tvlUsd: 7000, pools: 1, feed: 0, relayed: 0, posted: 0 });
  assert.equal(urls.length, before);
  assert.equal(h.calls.length, 0);
});
