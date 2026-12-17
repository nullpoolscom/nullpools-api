import assert from "node:assert/strict";
import { test } from "node:test";
import { PostgresStore } from "../src/store/postgres";
import type { MarketRow } from "../src/store/types";

const url = process.env.TEST_DATABASE_URL;

test("PostgresStore contract", { skip: url ? false : "TEST_DATABASE_URL is not set" }, async () => {
  const store = new PostgresStore(url!);
  await store.init();
  await store.init(); // migrations are idempotent
  try {
    const market: MarketRow = {
      chainId: 56, poolId: `0x${"ab".repeat(32)}`, vault: `0x${"cd".repeat(20)}`, token0: `0x${"01".repeat(20)}`, token1: `0x${"02".repeat(20)}`,
      symbol0: "A", name0: "Token A", decimals0: 18, symbol1: "B", name1: "Token B", decimals1: 6, creator: `0x${"03".repeat(20)}`,
      createdBlock: 10, createdTx: `0x${"04".repeat(32)}`, reserve0: "1", reserve1: "2", totalShares: "3", createdAt: 1, updatedAt: 1,
    };
    await store.upsertMarket(market);
    await store.upsertMarket({ ...market, reserve0: "5", updatedAt: 2 });
    const listed = await store.listMarkets(56);
    assert.equal(listed.length >= 1, true);
    assert.equal(listed.find((m) => m.poolId === market.poolId)?.reserve0, "5", "upsert replaces reserves");
    await store.setIndexCursor("test:56", 99);
    assert.equal(await store.getIndexCursor("test:56"), 99);
  } finally {
    await store.close();
  }
});
