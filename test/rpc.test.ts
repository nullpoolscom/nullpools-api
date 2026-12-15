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
    { jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: ["0x00"] },
    { jsonrpc: "2.0", id: 1, method: "eth_call", params: [], extra: true },
    { jsonrpc: "2.0", id: 1, method: "eth_call", params: [1, 2, 3] },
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

test("layerzero scan messages are mapped and unindexed hashes return an empty list", async () => {
  const h = harness();
  const hash = `0x${"ab".repeat(32)}`;
  h.respond(async () =>
    json({
      data: [
        {
          guid: `0x${"cd".repeat(32)}`,
          status: { name: "DELIVERED", message: "ok" },
          pathway: { srcEid: 30101, dstEid: 30500 },
          source: { status: "SUCCEEDED", tx: { txHash: hash } },
          verification: { dvn: { status: "SUCCEEDED" }, sealer: { status: "SUCCEEDED" } },
          destination: { status: "SUCCEEDED", tx: { txHash: "0x1" } },
        },
      ],
    }),
  );
  const res = await h.app.request(`/api/layerzero/messages/tx/${hash}`);
  assert.equal(res.status, 200);
  const payload = (await res.json()) as { messages: Array<Record<string, unknown>> };
  assert.equal(payload.messages[0]?.statusName, "DELIVERED");
  assert.equal(payload.messages[0]?.destinationEndpointId, 30500);

  h.respond(async () => new Response("", { status: 404 }));
  const empty = await h.app.request(`/api/layerzero/messages/tx/0x${"11".repeat(32)}`);
  assert.deepEqual(((await empty.json()) as { messages: unknown[] }).messages, []);

  assert.equal((await h.app.request("/api/layerzero/messages/tx/0x12")).status, 400);
});
