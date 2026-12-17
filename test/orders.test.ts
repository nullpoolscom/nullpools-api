import assert from "node:assert/strict";
import { test } from "node:test";
import { OrderBook } from "../src/services/orders";
import {
  accountFromSeed, addLiquidityDigest, claimFeesDigest, createMarketDigest, poolSwapDigest, removeLiquidityDigest, routeHashFor, swapDigest, withdrawDigest, ZERO_ADDRESS,
} from "../src/lib/mldsa/orders";
import { prepareKeyBlob } from "../src/lib/mldsa/prepareKey";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { bytesToHex, hexToBytes } from "viem";

const VAULT = "0x00000000000000000000000000000000000000aa" as const;
const USER = "0x00000000000000000000000000000000000000bb" as const;
const CHAIN = 8453;
let nowMs = 1_800_000_000_000;
const book = () => new OrderBook({ config: {} as never, now: () => nowMs, orderChains: [CHAIN, 1], vault: VAULT });
const seed = new Uint8Array(32).fill(11);
const keypair = ml_dsa44.keygen(seed);
const acct = accountFromSeed(seed);
const deadline = () => BigInt(Math.floor(nowMs / 1000) + 3600);

function withdrawBody(over: Record<string, unknown> = {}, orderOver: Record<string, unknown> = {}) {
  const order = { account: acct.accountId, token: ZERO_ADDRESS, amount: 1_000_000n, to: USER, relayerFee: 5_000n, relayer: ZERO_ADDRESS, nonce: 1n, deadline: deadline(), ...orderOver };
  const sig = acct.sign(withdrawDigest(BigInt(CHAIN), VAULT, order));
  return {
    kind: "withdraw", chainId: CHAIN, vault: VAULT, publicKey: bytesToHex(keypair.publicKey), signature: sig,
    order: Object.fromEntries(Object.entries(order).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
    ...over,
  };
}

test("accepts a validly signed withdraw order and lists it", () => {
  const b = book();
  const rec = b.submit(withdrawBody());
  assert.equal(b.list(CHAIN).length, 1);
  assert.equal(b.get(rec.id).kind, "withdraw");
});

test("rejects a tampered amount (signature no longer matches)", () => {
  const body = withdrawBody();
  (body.order as Record<string, string>).amount = "2000000";
  assert.throws(() => book().submit(body), /signature is not valid/);
});

test("rejects a public key that does not belong to the account", () => {
  const other = ml_dsa44.keygen(new Uint8Array(32).fill(12));
  assert.throws(() => book().submit(withdrawBody({ publicKey: bytesToHex(other.publicKey) })), /does not match the account/);
});

test("rejects fee above 1%, wrong chain, wrong vault, and short deadlines", () => {
  assert.throws(() => book().submit(withdrawBody({}, { relayerFee: 20_000n })), /exceeds 1%/);
  assert.throws(() => book().submit(withdrawBody({ chainId: 999 })), /not supported/);
  assert.throws(() => book().submit(withdrawBody({ vault: "0x00000000000000000000000000000000000000cc" })), /Unknown vault/);
  assert.throws(() => book().submit(withdrawBody({}, { deadline: BigInt(Math.floor(nowMs / 1000) + 5) })), /too soon/);
});

test("duplicate submissions conflict and expired orders disappear", () => {
  const b = book();
  const body = withdrawBody();
  b.submit(body);
  assert.throws(() => b.submit(body), /already submitted/);
  nowMs += 2 * 3600 * 1000;
  assert.equal(b.list(CHAIN).length, 0);
  nowMs -= 2 * 3600 * 1000;
});

test("swap orders need a route that matches the signed hash", () => {
  const route = { target: "0x00000000000000000000000000000000000000dd" as const, data: "0x1234" as const };
  const order = {
    account: acct.accountId, tokenIn: ZERO_ADDRESS, tokenOut: USER, amountIn: 10_000_000n, minOut: 1n,
    routeHash: routeHashFor(route.target, route.data), relayerFee: 1_000n, relayer: ZERO_ADDRESS, nonce: 2n, deadline: deadline(),
  };
  const sig = acct.sign(swapDigest(BigInt(CHAIN), VAULT, order));
  const str = Object.fromEntries(Object.entries(order).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
  const body = { kind: "swap", chainId: CHAIN, vault: VAULT, publicKey: bytesToHex(keypair.publicKey), signature: sig, order: str, route };
  assert.equal(book().submit(body).kind, "swap");
  assert.throws(() => book().submit({ ...body, route: { ...route, data: "0x9999" } }), /route does not match/);
});

test("prepared blob helper is available to the server", () => {
  assert.equal(prepareKeyBlob(hexToBytes(bytesToHex(keypair.publicKey))).length, 20545);
});

const T0 = "0x0000000000000000000000000000000000000001" as const;
const T1 = "0x0000000000000000000000000000000000000002" as const;
const strs = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
const poolBody = (kind: string, order: Record<string, unknown>, digest: `0x${string}`) => ({
  kind, chainId: CHAIN, vault: VAULT, publicKey: bytesToHex(keypair.publicKey), signature: acct.sign(digest), order: strs(order),
});
const tail = () => ({ relayerFee: 1_000n, relayer: ZERO_ADDRESS, nonce: BigInt(Math.floor(Math.random() * 1e9)), deadline: deadline() });

test("pool orders: create market, add/remove liquidity, pool swap and claim fees are accepted", () => {
  const b = book();
  const id = BigInt(CHAIN);
  const cm = { account: acct.accountId, token0: T0, token1: T1, amount0: 1_000_000n, amount1: 4_000_000n, feeSide: 0, ...tail() };
  const al = { account: acct.accountId, token0: T0, token1: T1, amount0Max: 1_000_000n, amount1Max: 1_000_000n, minShares: 1n, feeSide: 1, ...tail() };
  const rl = { account: acct.accountId, token0: T0, token1: T1, shares: 500n, min0: 0n, min1: 0n, feeSide: 0, ...tail() };
  const ps = { account: acct.accountId, tokenIn: T1, tokenOut: T0, amountIn: 1_000_000n, minOut: 1n, ...tail() };
  const cf = { account: acct.accountId, token0: T0, token1: T1, feeSide: 1, ...tail() };
  for (const [kind, order, digest] of [
    ["createMarket", cm, createMarketDigest(id, VAULT, cm)],
    ["addLiquidity", al, addLiquidityDigest(id, VAULT, al)],
    ["removeLiquidity", rl, removeLiquidityDigest(id, VAULT, rl)],
    ["poolSwap", ps, poolSwapDigest(id, VAULT, ps)],
    ["claimFees", cf, claimFeesDigest(id, VAULT, cf)],
  ] as const) {
    const rec = b.submit(poolBody(kind, order, digest));
    assert.equal(rec.kind, kind);
    assert.equal(rec.route, null);
  }
  assert.equal(b.list(CHAIN).length, 5);
});

test("pool orders: tampered amounts, unsorted tokens and fee above 1% are rejected", () => {
  const id = BigInt(CHAIN);
  const cm = { account: acct.accountId, token0: T0, token1: T1, amount0: 1_000_000n, amount1: 4_000_000n, feeSide: 0, ...tail() };
  const body = poolBody("createMarket", cm, createMarketDigest(id, VAULT, cm));
  (body.order as Record<string, string>).amount1 = "5000000";
  assert.throws(() => book().submit(body), /signature is not valid/);
  const bad = { ...cm, token0: T1, token1: T0 };
  assert.throws(() => book().submit(poolBody("createMarket", bad, createMarketDigest(id, VAULT, bad))), /token0 must sort below token1/);
  const rich = { ...cm, relayerFee: 20_000n };
  assert.throws(() => book().submit(poolBody("createMarket", rich, createMarketDigest(id, VAULT, rich))), /exceeds 1%/);
});
