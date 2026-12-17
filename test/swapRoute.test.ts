import assert from "node:assert/strict";
import { test } from "node:test";
import { harness, ORIGIN } from "./helpers";

const KEY = "test-key-123";
const FRESH = "0x" + "ab".repeat(20);
const REFUND = "0x" + "cd".repeat(20);
const DEPOSIT = "0x" + "11".repeat(20);
const STARK = "0x" + "23".repeat(32);
const CURRENCIES = [
  { ticker: "eth", network: "base", name: "Ethereum (Base)", enabled: true, isAvailableFloat: true, validationAddress: "^(0x)[0-9A-Fa-f]{40}$" },
  { ticker: "strk", network: "starknet", name: "Starknet", enabled: true, isAvailableFloat: true, validationAddress: "^(0x)[0-9A-Fa-f]{60,64}$" },
  { ticker: "usdc", network: "starknet", name: "USDC (Starknet)", enabled: true, isAvailableFloat: false },
];
// Shape of a real v3 order (captured from the live API).
const order = (extra: Record<string, unknown> = {}) => ({ id: "6da42l76ruxn30qs", addressFrom: DEPOSIT, addressTo: STARK, amountFrom: "0.01", amountTo: "331.8", status: "waiting", txFrom: null, txTo: null, type: "floating", ...extra });
const route = (url: string, createBody: unknown) => (url.includes("/v3/currencies") ? ok(CURRENCIES) : ok(createBody));
const PAIR = { tickerFrom: "eth", networkFrom: "base", tickerTo: "strk", networkTo: "starknet" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = (result: unknown) => json({ result, traceId: "t" });
const H = { "content-type": "application/json", origin: ORIGIN };
const post = (h: ReturnType<typeof harness>, path: string, body: unknown, method = "POST") =>
  h.app.request(`/api/swap-route/${path}`, { method, headers: H, body: JSON.stringify(body) });
const get = (h: ReturnType<typeof harness>, path: string) => h.app.request(`/api/swap-route/${path}`, { headers: { origin: ORIGIN } });
const hdr = (c: { init?: RequestInit }) => c.init?.headers as Record<string, string>;
type Obj = Record<string, unknown>;

test("reports whether the route is configured", async () => {
  assert.deepEqual(await (await get(harness(), "status")).json(), { configured: false });
  assert.deepEqual(await (await get(harness({ SIMPLESWAP_API_KEY: KEY }), "status")).json(), { configured: true });
});

test("without a key every call is refused and nothing leaves the server", async () => {
  const h = harness();
  assert.equal((await post(h, "range", PAIR)).status, 503);
  assert.equal(h.calls.length, 0);
});

test("range and estimate use v3 paths, the key header, and never forward a client IP", async () => {
  const h = harness({ SIMPLESWAP_API_KEY: KEY });
  h.respond((url) => (url.includes("/v3/ranges") ? ok({ min: "0.01", max: null }) : ok({ estimatedAmount: "123.4" })));
  assert.deepEqual(await (await post(h, "range", PAIR)).json(), { min: "0.01", max: null });
  assert.deepEqual(await (await post(h, "estimate", { ...PAIR, amount: "0.5" })).json(), { toAmount: "123.4" });
  assert.match(h.calls[0]!.url, /\/v3\/ranges\?/);
  assert.match(h.calls[0]!.url, /tickerFrom=eth/);
  assert.match(h.calls[0]!.url, /networkTo=starknet/);
  assert.match(h.calls[1]!.url, /\/v3\/estimates\?.*amount=0.5/);
  for (const c of h.calls) {
    assert.ok(!c.url.includes(KEY));
    assert.equal(hdr(c)["x-api-key"], KEY);
    assert.equal(hdr(c)["x-client-ip"], undefined);
  }
});

test("estimate accepts a bare number result", async () => {
  const h = harness({ SIMPLESWAP_API_KEY: KEY });
  h.respond(() => ok(98.7));
  assert.deepEqual(await (await post(h, "estimate", { ...PAIR, amount: "1" })).json(), { toAmount: "98.7" });
  h.respond(() => ok({}));
  assert.equal((await post(h, "estimate", { ...PAIR, amount: "1" })).status, 502);
});

test("creates a floating-rate exchange and returns the deposit address", async () => {
  const h = harness({ SIMPLESWAP_API_KEY: KEY });
  h.respond((url) => route(url, order()));
  const res = await post(h, "exchanges", { ...PAIR, amount: "0.5", addressTo: STARK, userRefundAddress: REFUND });
  assert.equal(res.status, 201);
  const body = (await res.json()) as Obj;
  assert.equal(body.id, "6da42l76ruxn30qs");
  assert.equal(body.depositAddress, DEPOSIT);
  const create = h.calls.find((c) => c.init?.method === "POST")!;
  const sent = JSON.parse(String(create.init?.body)) as Obj;
  assert.match(create.url, /\/v3\/exchanges$/);
  assert.equal(sent.addressTo, STARK);
  assert.equal(sent.userRefundAddress, REFUND);
  assert.equal(sent.fixed, false);
  assert.equal(sent.tickerFrom, "eth");
});

test("creates an exchange without a refund address", async () => {
  const h = harness({ SIMPLESWAP_API_KEY: KEY });
  h.respond((url) => route(url, order()));
  const res = await post(h, "exchanges", { ...PAIR, amount: "0.5", addressTo: STARK });
  assert.equal(res.status, 201);
  const create = h.calls.find((c) => c.init?.method === "POST")!;
  assert.equal("userRefundAddress" in (JSON.parse(String(create.init?.body)) as Obj), false);
});

test("rejects an order whose payout address was changed upstream, or that is incomplete", async () => {
  const h = harness({ SIMPLESWAP_API_KEY: KEY });
  const req = { ...PAIR, amount: "0.5", addressTo: STARK, userRefundAddress: REFUND };
  h.respond((url) => route(url, order({ addressTo: "0x" + "ee".repeat(32) })));
  assert.equal((await post(h, "exchanges", req)).status, 502);
  h.respond((url) => route(url, { id: "abc123def456" }));
  assert.equal((await post(h, "exchanges", req)).status, 502);
});

test("validates input before calling the exchange", async () => {
  const h = harness({ SIMPLESWAP_API_KEY: KEY });
  const base = { ...PAIR, amount: "1", addressTo: STARK, userRefundAddress: REFUND };
  for (const bad of [
    { ...base, amount: "-1" }, { ...base, amount: "0" }, { ...base, addressTo: "nope" },
    { ...base, tickerFrom: "ETH; drop" }, { ...base, extra: 1 }, { ...base, extraIdTo: "bad memo!" },
  ]) assert.equal((await post(h, "exchanges", bad)).status, 400);
  assert.equal(h.calls.length, 0);
});

test("checks the pair and the address formats published by the exchange", async () => {
  const h = harness({ SIMPLESWAP_API_KEY: KEY });
  h.respond((url) => route(url, order()));
  const base = { ...PAIR, amount: "1", addressTo: STARK, userRefundAddress: REFUND };
  // an EVM-length address is not a Starknet address
  assert.equal((await post(h, "exchanges", { ...base, addressTo: "0x" + "ab".repeat(20) })).status, 400);
  // a Starknet-length address is not a Base address
  assert.equal((await post(h, "exchanges", { ...base, userRefundAddress: STARK })).status, 400);
  // asset that has no floating-rate flow
  assert.equal((await post(h, "exchanges", { ...base, tickerTo: "usdc" })).status, 400);
  // unknown asset
  assert.equal((await post(h, "exchanges", { ...base, tickerTo: "nope" })).status, 400);
  assert.ok(h.calls.every((c) => c.init?.method !== "POST"), "no order was created");
});

test("reads status and flags finished and failed orders", async () => {
  const h = harness({ SIMPLESWAP_API_KEY: KEY });
  h.respond(() => ok({ status: "finished", txFrom: "0xin", txTo: "0xout", amountFrom: "0.5", amountTo: "120" }));
  const done = (await (await get(h, "exchanges/abc123def456")).json()) as Obj;
  assert.equal(done.finished, true);
  assert.equal(done.payoutHash, "0xout");
  assert.match(h.calls[0]!.url, /\/v3\/exchanges\/abc123def456$/);
  h.respond(() => ok({ status: "Refunded" }));
  assert.equal(((await (await get(h, "exchanges/abc123def456")).json()) as Obj).failed, true);
  h.respond(() => ok({}));
  assert.equal((await get(h, "exchanges/abc123def456")).status, 502);
  assert.equal((await get(h, "exchanges/..%2Fx")).status, 400);
});

test("confirms a deposit with the documented body", async () => {
  const h = harness({ SIMPLESWAP_API_KEY: KEY });
  h.respond(() => ok({}));
  const res = await post(h, "exchanges/abc123def456/confirm", { txFrom: "0x" + "99".repeat(32), depositAddress: DEPOSIT, targetAddress: FRESH }, "PUT");
  assert.equal(res.status, 200);
  const sent = JSON.parse(String(h.calls[0]!.init?.body)) as Obj;
  assert.equal(h.calls[0]!.init?.method, "PUT");
  assert.equal(sent.publicId, "abc123def456");
  assert.equal(sent.providerUserDepositAddress, DEPOSIT);
  assert.equal(sent.targetAddress, FRESH);
  assert.equal((await post(h, "exchanges/abc123def456/confirm", { txFrom: "x" }, "PUT")).status, 400);
});

test("lists currencies by ticker and network and caches the answer", async () => {
  const h = harness({ SIMPLESWAP_API_KEY: KEY });
  h.respond(() => ok([{ ticker: "ETH", network: "base", name: "Ethereum" }, { ticker: "strk", network: "starknet", hasExtraId: false }, { ticker: "bad ticker", network: "x" }]));
  const body = (await (await get(h, "currencies")).json()) as { currencies: Array<{ ticker: string; network: string }> };
  assert.deepEqual(body.currencies.map((c) => `${c.ticker}:${c.network}`), ["eth:base", "strk:starknet"]);
  await get(h, "currencies");
  assert.equal(h.calls.length, 1);
});

test("upstream failures never leak the key", async () => {
  const h = harness({ SIMPLESWAP_API_KEY: KEY });
  h.respond(() => json({ message: "denied" }, 401));
  const denied = await post(h, "range", PAIR);
  assert.equal(denied.status, 503);
  assert.ok(!(await denied.text()).includes(KEY));
  h.respond(() => { throw new Error(`connect failed for ${KEY}`); });
  const down = await post(h, "range", PAIR);
  assert.equal(down.status, 502);
  assert.ok(!(await down.text()).includes(KEY));
  h.respond(() => json({ message: `Pair is inactive ${KEY}` }, 400));
  const rej = await post(h, "range", PAIR);
  assert.equal(rej.status, 400);
  assert.ok(!(await rej.text()).includes(KEY));
  h.respond(() => json({}, 429));
  assert.equal((await post(h, "range", PAIR)).status, 429);
  h.respond(() => json({}, 404));
  assert.equal((await post(h, "range", PAIR)).status, 404);
});
