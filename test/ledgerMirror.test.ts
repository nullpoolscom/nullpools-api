import assert from "node:assert/strict";
import test from "node:test";
import { byteArrayFelts, submitOrderCalldata } from "../src/lib/ledgerCodec";
import { LedgerMirror, type LedgerPoster } from "../src/services/ledgerMirror";
import type { OrderRecord } from "../src/services/orders";

const ACCOUNT = `0x${"ab".repeat(32)}` as const;
const record = (n: number, account: `0x${string}` = ACCOUNT, over: Partial<OrderRecord> = {}): OrderRecord => ({
  id: `0x${n.toString(16).padStart(64, "0")}`,
  kind: "withdraw",
  chainId: 4663,
  vault: "0x5Bb8dfbcEb4e883B9E9C11b515A10fFe122264c9",
  account,
  publicKey: `0x${"11".repeat(1312)}`,
  signature: `0x${"22".repeat(2420)}`,
  order: { account, token: "0x0000000000000000000000000000000000000000", amount: "1", to: "0x0000000000000000000000000000000000000001", relayerFee: "0", relayer: "0x0000000000000000000000000000000000000000", nonce: String(n), deadline: "4102444800" },
  route: null, relayerFee: "0", notional: "1", deadline: 4102444800, createdAt: 0, reportedTx: null,
  ...over,
} as OrderRecord);

const poster = (fail = 0): LedgerPoster & { calls: string[][] } => {
  let left = fail;
  const calls: string[][] = [];
  return { calls, post: async (cd) => { if (left-- > 0) throw new Error("rpc down"); calls.push(cd); return "0xabc"; } };
};
const mirror = (p: LedgerPoster | null, o: Partial<ConstructorParameters<typeof LedgerMirror>[0]> = {}) =>
  new LedgerMirror({ poster: p, now: () => 1_000_000, perHour: 100, perAccountPerHour: 6, ...o });

test("byte arrays use the Cairo layout: full words, pending word, pending length", () => {
  assert.deepEqual(byteArrayFelts(new Uint8Array()), ["0x0", "0x0", "0x0"]);
  const f = byteArrayFelts(new Uint8Array(32).fill(1));
  assert.equal(f.length, 4); // count, one full word, pending word, pending length
  assert.equal(f[0], "0x1");
  assert.equal(f[3], "0x1");
});

test("submit_order calldata starts with the account id, chain, vault and kind", () => {
  const cd = submitOrderCalldata(record(1) as never);
  assert.equal(cd[0], `0x${"ab".repeat(16)}`);
  assert.equal(cd[1], `0x${"ab".repeat(16)}`);
  assert.equal(BigInt(cd[2]!), 4663n);
  assert.equal(BigInt(cd[3]!), BigInt("0x5Bb8dfbcEb4e883B9E9C11b515A10fFe122264c9"));
  assert.equal(cd[4], "0x0"); // kind withdraw
});

test("a valid order is posted once by the service wallet", async () => {
  const p = poster();
  const m = mirror(p);
  assert.equal(m.enqueue(record(1)), true);
  assert.equal(m.enqueue(record(1)), false); // same id is not posted twice
  await m.idle();
  assert.equal(p.calls.length, 1);
});

test("nothing happens when no service wallet is configured", async () => {
  const m = mirror(null);
  assert.equal(m.enabled, false);
  assert.equal(m.enqueue(record(1)), false);
});

test("a failed post is retried once, then skipped without stopping the queue", async () => {
  const p = poster(1);
  const m = mirror(p);
  m.enqueue(record(1)); m.enqueue(record(2));
  await m.idle();
  assert.equal(p.calls.length, 2);
  const q = poster(2);
  const n = mirror(q);
  n.enqueue(record(3)); n.enqueue(record(4));
  await n.idle();
  assert.equal(q.calls.length, 1); // the first failed twice and was skipped, the second went through
});

test("per-account and overall hourly limits bound what the wallet can spend", async () => {
  const p = poster();
  const m = mirror(p, { perAccountPerHour: 2, perHour: 3 });
  assert.equal(m.enqueue(record(1)), true);
  assert.equal(m.enqueue(record(2)), true);
  assert.equal(m.enqueue(record(3)), false); // third for the same account
  await m.idle();
  assert.equal(m.enqueue(record(4, `0x${"cd".repeat(32)}`)), true);
  assert.equal(m.enqueue(record(5, `0x${"ef".repeat(32)}`)), false); // overall limit of 3 reached
  await m.idle();
  assert.equal(p.calls.length, 3);
});

test("an order too large for the ledger is skipped", async () => {
  const p = poster();
  const m = mirror(p);
  m.enqueue(record(1, ACCOUNT, { order: { ...record(1).order, pad: "x".repeat(1000) } }));
  await m.idle();
  assert.equal(p.calls.length, 0);
});

test("exempt accounts skip both hourly limits, other accounts keep them", async () => {
  const OTHER = `0x${"cd".repeat(32)}` as const;
  const p = poster();
  const m = mirror(p, { perHour: 3, perAccountPerHour: 2, exemptAccounts: [ACCOUNT.toUpperCase().replace("0X", "0x")] });
  for (let i = 1; i <= 10; i++) assert.equal(m.enqueue(record(i)), true); // exempt: no limit
  assert.equal(m.enqueue(record(20, OTHER)), true);
  assert.equal(m.enqueue(record(21, OTHER)), true);
  assert.equal(m.enqueue(record(22, OTHER)), false); // per-account limit still applies to others
  await m.idle();
  assert.equal(p.calls.length, 12);
});
