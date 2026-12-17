import assert from "node:assert/strict";
import { test } from "node:test";
import type { Address, Hex } from "viem";
import { MarketIndex, type CreatedLog, type IndexedChain, type MarketReader } from "../src/services/marketIndex";
import { MemoryStore } from "../src/store/memory";

const VAULT = "0xC33f5be802489609fFeeB08A7d983303e3700000" as Address;
const A = "0x00000000000000000000000000000000000000aa" as Address;
const B = "0x00000000000000000000000000000000000000bb" as Address;
const chain: IndexedChain = { chainId: 56, name: "BNB Chain", nativeSymbol: "BNB", nativeName: "BNB", rpcUrl: "http://x" };
const poolId = `0x${"11".repeat(32)}` as Hex;
const log: CreatedLog = { poolId, token0: A, token1: B, creator: `0x${"22".repeat(32)}` as Hex, block: 950, txHash: `0x${"33".repeat(32)}` as Hex };

function reader(over: Partial<MarketReader> & { limit?: number } = {}): MarketReader & { calls: number } {
  const r = {
    calls: 0,
    latestBlock: async () => 1000,
    hasCode: async () => true,
    createdLogs: async (_v: Address, from: number, to: number) => {
      r.calls += 1;
      if (over.limit && to - from + 1 > over.limit) throw new Error("range too large");
      return log.block >= from && log.block <= to ? [log] : [];
    },
    createdInTx: async () => [log],
    pool: async () => ({ reserve0: 5n, reserve1: 7n, totalShares: 9n }),
    token: async (t: Address) => ({ symbol: t === A ? "AAA" : "BBB", name: t === A ? "Token A" : "Token B", decimals: 18 }),
    ...over,
  };
  return r as never;
}

const make = (r: MarketReader, store = new MemoryStore()) =>
  ({ store, idx: new MarketIndex({ store, vault: VAULT, chains: [chain], reader: () => r, now: () => 1_000_000, fromBlock: () => 900 }) });

test("indexing stores a market with token names and reserves, and remembers where it stopped", async () => {
  const { store, idx } = make(reader());
  await idx.indexChain(chain);
  const rows = await store.listMarkets(56);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.symbol0, rows[0]!.name1, rows[0]!.reserve0, rows[0]!.reserve1], ["AAA", "Token B", "5", "7"]);
  assert.equal(await store.getIndexCursor("markets:56"), 1000);
});

test("a node that caps the log range is still read in full", async () => {
  const r = reader({ limit: 1000 });
  const { store, idx } = make(r);
  await idx.indexChain(chain);
  assert.equal((await store.listMarkets()).length, 1);
});

test("reporting a creation transaction stores the market without waiting for a scan", async () => {
  const { store, idx } = make(reader());
  assert.equal(await idx.report(56, log.txHash), 1);
  assert.equal((await store.listMarkets(56)).length, 1);
  assert.equal(await idx.report(56, log.txHash), 1);
  assert.equal((await store.listMarkets(56)).length, 1);
});

test("a report for a chain that is not indexed or a bad hash is refused", async () => {
  const { idx } = make(reader());
  await assert.rejects(idx.report(1, log.txHash), /not indexed/);
  await assert.rejects(idx.report(56, "0x12"), /transaction hash/);
});

test("a chain without the vault is skipped", async () => {
  const { store, idx } = make(reader({ hasCode: async () => false }));
  await idx.indexChain(chain);
  assert.equal((await store.listMarkets()).length, 0);
});
