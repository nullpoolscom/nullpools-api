import assert from "node:assert/strict";
import { test } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { heartbeatMessage, RelayerRegistry } from "../src/services/relayers";

const acct = privateKeyToAccount(`0x${"11".repeat(32)}`);
const other = privateKeyToAccount(`0x${"22".repeat(32)}`);
let nowMs = 1_800_000_000_000;
const reg = () => new RelayerRegistry({ now: () => nowMs });
const beat = async (a: typeof acct, chainIds: number[], ts = Math.floor(nowMs / 1000)) => ({
  address: a.address, chainIds, timestamp: ts, signature: await a.signMessage({ message: heartbeatMessage(a.address, [...chainIds].sort((x, y) => x - y), ts) }),
});

test("message format is fixed (the relayer package signs the same text)", () => {
  assert.equal(
    heartbeatMessage("0xAbC0000000000000000000000000000000000001", [1, 4663], 1800000000),
    "Nullpools relayer heartbeat\naddress: 0xabc0000000000000000000000000000000000001\nchains: 1,4663\ntime: 1800000000",
  );
});

test("accepts a signed heartbeat and lists the relayer for its chains", async () => {
  const r = reg();
  await r.heartbeat(await beat(acct, [4663, 1]));
  assert.equal(r.ready().length, 1);
  assert.deepEqual(r.ready(4663)[0]!.chainIds, [1, 4663]);
  assert.equal(r.ready(8453).length, 0);
});

test("rejects a signature from another key", async () => {
  const r = reg();
  const body = await beat(other, [1]);
  await assert.rejects(r.heartbeat({ ...body, address: acct.address }), /does not match/);
});

test("rejects a changed chain list and a stale timestamp", async () => {
  const r = reg();
  const body = await beat(acct, [1]);
  await assert.rejects(r.heartbeat({ ...body, chainIds: [1, 56] }), /does not match/);
  await assert.rejects(r.heartbeat(await beat(acct, [1], Math.floor(nowMs / 1000) - 600)), /too far/);
});

test("a relayer drops off the list when its heartbeats stop", async () => {
  const r = reg();
  await r.heartbeat(await beat(acct, [1]));
  nowMs += 61_000;
  assert.equal(r.ready().length, 0);
});
