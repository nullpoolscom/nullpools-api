import assert from "node:assert/strict";
import { test } from "node:test";
import { harness, json, post, ORIGIN } from "./helpers";

test("healthz answers on /healthz and /api/healthz", async () => {
  const h = harness();
  for (const path of ["/healthz", "/api/healthz"]) {
    const res = await h.app.request(path);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
  }
});

test("robinhood proxy forwards allowlisted reads to the public RPC after verifying chain 4663", async () => {
  const h = harness();
  h.respond(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    return json({ jsonrpc: "2.0", id: body.id, result: body.method === "eth_chainId" ? "0x1237" : "0x10" });
  });
  const res = await post(h, "/api/robinhood-rpc", { jsonrpc: "2.0", id: 7, method: "eth_blockNumber", params: [] });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { jsonrpc: "2.0", id: 7, result: "0x10" });
  assert.ok(h.calls.every((call) => call.url === "https://rpc.mainnet.chain.robinhood.com"));
});

test("robinhood proxy refuses a node on the wrong chain", async () => {
  const h = harness();
  h.respond(async (_url, init) => json({ jsonrpc: "2.0", id: JSON.parse(String(init?.body)).id, result: "0x1" }));
  const res = await post(h, "/api/robinhood-rpc", { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] });
  assert.equal(res.status, 503);
});

test("proxies reject write methods, extra fields and too many params", async () => {
  const h = harness();
  h.respond(async () => json({ jsonrpc: "2.0", id: 1, result: "0x1237" }));
  const bad = [
    { jsonrpc: "2.0", id: 1, method: "eth_sendTransaction", params: [{}] },
    { jsonrpc: "2.0", id: 1, method: "debug_traceCall", params: [] },
    { jsonrpc: "2.0", id: 1, method: "eth_call", params: [], extra: true },
    { jsonrpc: "2.0", id: 1, method: "eth_call", params: [1, 2, 3, 4] },
  ];
  for (const body of bad) assert.equal((await post(h, "/api/robinhood-rpc", body)).status, 400);
  const sn = await post(h, "/api/starknet-rpc", { jsonrpc: "2.0", id: 1, method: "starknet_addInvokeTransaction", params: [] });
  assert.equal(sn.status, 400);
});

test("starknet proxy verifies SN_MAIN", async () => {
  const h = harness();
  h.respond(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    return json({ jsonrpc: "2.0", id: body.id, result: body.method === "starknet_chainId" ? "0x534e5f4d41494e" : 123 });
  });
  const res = await post(h, "/api/starknet-rpc", { jsonrpc: "2.0", id: 1, method: "starknet_blockNumber", params: [] });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { result: number }).result, 123);

  const wrong = harness();
  wrong.respond(async () => json({ jsonrpc: "2.0", id: 1, result: "0x534e5f5345504f4c4941" }));
  assert.equal((await post(wrong, "/api/starknet-rpc", { jsonrpc: "2.0", id: 1, method: "starknet_blockNumber", params: [] })).status, 503);
});

test("untrusted origins are refused and rate limits apply", async () => {
  const h = harness({ RPC_RATE_LIMIT_PER_MINUTE: "2" });
  h.respond(async () => json({ jsonrpc: "2.0", id: 1, result: "0x1237" }));
  const body = { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] };
  assert.equal((await post(h, "/api/robinhood-rpc", body, { origin: "https://evil.example" })).status, 403);
  assert.equal((await post(h, "/api/robinhood-rpc", body)).status, 200);
  assert.equal((await post(h, "/api/robinhood-rpc", body)).status, 200);
  const limited = await post(h, "/api/robinhood-rpc", body);
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get("retry-after"));
  assert.ok(ORIGIN);
});

test("robinhood proxy forwards the fee, gas and broadcast methods the app needs", async () => {
  const h = harness();
  h.respond(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    return json({ jsonrpc: "2.0", id: body.id, result: body.method === "eth_chainId" ? "0x1237" : "0x1" });
  });
  for (const method of ["eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_estimateGas", "eth_getTransactionCount", "eth_sendRawTransaction"]) {
    const res = await post(h, "/api/robinhood-rpc", { jsonrpc: "2.0", id: 1, method, params: [] });
    assert.equal(res.status, 200, method);
  }
});

test("robinhood proxy accepts a request with no params field, as browser clients send it", async () => {
  const h = harness();
  h.respond(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    return json({ jsonrpc: "2.0", id: body.id, result: body.method === "eth_chainId" ? "0x1237" : "0x1322700" });
  });
  const res = await post(h, "/api/robinhood-rpc", { jsonrpc: "2.0", id: 1, method: "eth_gasPrice" });
  assert.equal(res.status, 200);
  const feeHistory = await post(h, "/api/robinhood-rpc", { jsonrpc: "2.0", id: 2, method: "eth_feeHistory", params: ["0x4", "latest", [25, 75]] });
  assert.equal(feeHistory.status, 200);
});
