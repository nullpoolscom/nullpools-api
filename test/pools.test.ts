import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { registrationMessage } from "../src/services/pools";
import { harness, post, type Harness } from "./helpers";

const creator = privateKeyToAccount(`0x${"51".repeat(32)}`);
const POOL = `0x${"aa".repeat(32)}`;
const TX = `0x${"bb".repeat(32)}`;
const ASSET0 = `0x${"01".repeat(32)}`;
const ASSET1 = `0x${"02".repeat(32)}`;
const TOKEN0 = "0x" + "10".repeat(20);
const TOKEN1 = "0x" + "20".repeat(20);

function setup(): Harness {
  const h = harness();
  h.evm.markets.set(POOL, {
    currency0: TOKEN0, currency1: TOKEN1, assetId0: ASSET0, assetId1: ASSET1,
    hook: "0x" + "99".repeat(20), creator: creator.address, poolFee: 3000, tickSpacing: 60, registeredAtBlock: 5n, active: true,
  });
  for (const [id, token] of [[ASSET0, TOKEN0], [ASSET1, TOKEN1]] as const) {
    h.evm.vault.set(id, { originalToken: token, starknetRepresentation: `0x${"00".repeat(32)}`, decimals: 6, enabled: true, registered: true });
  }
  h.evm.creations.set(`${TX}:${POOL}`, creator.address);
  return h;
}

async function signed(h: Harness, signer = creator, issuedAt = Math.floor(h.clock.ms / 1000)) {
  const signature = await signer.signMessage({ message: registrationMessage(POOL, TX, issuedAt) });
  return { transactionHash: TX, authorizationTimestamp: issuedAt, signature };
}

test("GET reports not_started assets and 404 for unknown pools", async () => {
  const h = setup();
  const res = await h.app.request(`/api/pools/${POOL}/asset-registrations`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { crossChainReady: boolean; assets: Array<{ status: string }> };
  assert.equal(body.crossChainReady, false);
  assert.deepEqual(body.assets.map((a) => a.status), ["not_started", "not_started"]);
  assert.equal((await h.app.request(`/api/pools/0x${"cc".repeat(32)}/asset-registrations`)).status, 404);
  assert.equal((await h.app.request(`/api/pools/0x12/asset-registrations`)).status, 400);
});

test("POST from the creator registers both assets once (idempotent)", async () => {
  const h = setup();
  const res = await post(h, `/api/pools/${POOL}/asset-registrations`, await signed(h));
  assert.equal(res.status, 200);
  const body = (await res.json()) as { assets: Array<{ status: string; transactionHash: string }> };
  assert.deepEqual(body.assets.map((a) => a.status), ["submitted", "submitted"]);
  assert.equal(h.starknet.registered.length, 2);

  await post(h, `/api/pools/${POOL}/asset-registrations`, await signed(h));
  assert.equal(h.starknet.registered.length, 2, "a repeated request inside the cooldown must not resubmit");
});

test("registration becomes confirmed once the OApp knows the representation", async () => {
  const h = setup();
  await post(h, `/api/pools/${POOL}/asset-registrations`, await signed(h));
  h.starknet.assets.set(BigInt(ASSET0), { sourceToken: BigInt(TOKEN0), representation: 0x77n, decimals: 6 });
  h.starknet.assets.set(BigInt(ASSET1), { sourceToken: BigInt(TOKEN1), representation: 0x78n, decimals: 6 });
  const body = (await (await h.app.request(`/api/pools/${POOL}/asset-registrations`)).json()) as { crossChainReady: boolean; assets: Array<{ status: string; representationAddress: string }> };
  assert.equal(body.crossChainReady, true);
  assert.equal(body.assets[0]?.representationAddress, "0x77");
});

test("POST rejects non-creators, stale timestamps and unconfirmed creations", async () => {
  const h = setup();
  const path = `/api/pools/${POOL}/asset-registrations`;
  const stranger = privateKeyToAccount(`0x${"52".repeat(32)}`);
  assert.equal((await post(h, path, await signed(h, stranger))).status, 400);
  assert.equal((await post(h, path, await signed(h, creator, Math.floor(h.clock.ms / 1000) - 3600))).status, 400);
  h.evm.creations.clear();
  assert.equal((await post(h, path, await signed(h))).status, 400);
  assert.equal(h.starknet.registered.length, 0);
});

test("assets missing from the vault are never registered", async () => {
  const h = setup();
  h.evm.vault.delete(ASSET1);
  const res = await post(h, `/api/pools/${POOL}/asset-registrations`, await signed(h));
  const body = (await res.json()) as { assets: Array<{ status: string }> };
  assert.deepEqual(body.assets.map((a) => a.status), ["submitted", "unavailable"]);
  assert.equal(h.starknet.registered.length, 1);
});
