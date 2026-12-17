import assert from "node:assert/strict";
import { test } from "node:test";
import { parseQuoteRequest } from "../src/services/quotes";

const base = {
  sellToken: "0x00000000000000000000000000000000000000aa",
  buyToken: "0x00000000000000000000000000000000000000bb",
  sellAmount: "1000",
  taker: "0x00000000000000000000000000000000000000cc",
  slippageBps: 50,
};

test("chainId defaults to Robinhood and other supported chains are accepted", () => {
  assert.equal(parseQuoteRequest(base).chainId, 4663);
  assert.equal(parseQuoteRequest({ ...base, chainId: 8453 }).chainId, 8453);
});
test("unsupported chains are rejected", () => {
  assert.throws(() => parseQuoteRequest({ ...base, chainId: 1329 }), /not available for this chain/);
  assert.throws(() => parseQuoteRequest({ ...base, chainId: 5 }), /not available for this chain/);
});
