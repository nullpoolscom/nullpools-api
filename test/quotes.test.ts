import assert from "node:assert/strict";
import { test } from "node:test";
import { harness, json, post } from "./helpers";

const TOKEN_A = "0x" + "a1".repeat(20);
const TOKEN_B = "0x" + "b2".repeat(20);
const TAKER = "0x" + "c3".repeat(20);
const ROUTER = "0x" + "d4".repeat(20);
const request = { sellToken: TOKEN_A, buyToken: TOKEN_B, sellAmount: "1000000", taker: TAKER, slippageBps: 50 };

test("kyber quote is built from routes + build and matches the web contract", async () => {
  const h = harness(); // the Robinhood slug is built in
  h.respond(async (url) =>
    url.includes("/routes?")
      ? json({ data: { routeSummary: { tokenIn: TOKEN_A }, routerAddress: ROUTER } })
      : json({ data: { amountOut: "990000", data: "0x1234", routerAddress: ROUTER, gas: "210000" } }),
  );
  const res = await post(h, "/api/kyber/quote", request);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    chainId: 4663,
    sellToken: TOKEN_A,
    buyToken: TOKEN_B,
    sellAmount: "1000000",
    buyAmount: "990000",
    allowanceTarget: ROUTER,
    transaction: { to: ROUTER, data: "0x1234", value: "0", gas: "210000" },
  });
});

test("kyber is unavailable on a chain it has no slug for; invalid requests are 400", async () => {
  const h = harness();
  assert.equal((await post(h, "/api/kyber/quote", { ...request, chainId: 57073 })).status, 503); // Ink: 0x only
  assert.equal((await post(h, "/api/kyber/quote", { ...request, sellAmount: "0" })).status, 400);
  assert.equal((await post(h, "/api/kyber/quote", { ...request, buyToken: TOKEN_A })).status, 400);
  assert.equal((await post(h, "/api/kyber/quote", { ...request, extra: 1 })).status, 400);
});

test("0x quote requires an API key and maps the allowance spender", async () => {
  assert.equal((await post(harness(), "/api/zero-x/quote", request)).status, 503);
  const h = harness({ ZEROX_API_KEY: "test-key" });
  h.respond(async () =>
    json({
      buyAmount: "5",
      liquidityAvailable: true,
      issues: { allowance: { spender: ROUTER } },
      transaction: { to: ROUTER, data: "0xabcd", value: "0", gas: "100" },
    }),
  );
  const res = await post(h, "/api/zero-x/quote", request);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { allowanceTarget: string; buyAmount: string };
  assert.equal(body.allowanceTarget, ROUTER);
  assert.equal(body.buyAmount, "5");
  assert.equal((h.calls[0]?.init?.headers as Record<string, string>)["0x-api-key"], "test-key");
});

test("native sell token needs no allowance and carries value", async () => {
  const h = harness({ ZEROX_API_KEY: "k" });
  h.respond(async () => json({ buyAmount: "9", transaction: { to: ROUTER, data: "0x", value: "1000000" } }));
  const res = await post(h, "/api/zero-x/quote", { ...request, sellToken: "0x" + "ee".repeat(20) });
  const body = (await res.json()) as { allowanceTarget: unknown; transaction: { value: string } };
  assert.equal(body.allowanceTarget, null);
  assert.equal(body.transaction.value, "1000000");
});

test("solana quote uses Raydium and reports other venues as unavailable", async () => {
  const h = harness();
  const sol = "So11111111111111111111111111111111111111112";
  const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  h.respond(async () =>
    json({ success: true, data: { inputMint: sol, outputMint: usdc, inputAmount: "1000", outputAmount: "150", otherAmountThreshold: "149", priceImpactPct: 0.01 } }),
  );
  const ok = await post(h, "/api/solana/quote", { inputMint: sol, outputMint: usdc, amount: "1000", slippageBps: 50 });
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { minimumOutputAmount: string }).minimumOutputAmount, "149");
  const orca = await post(h, "/api/solana/quote", { inputMint: sol, outputMint: usdc, amount: "1000", slippageBps: 50, venue: "orca" });
  assert.equal(orca.status, 503);
});
