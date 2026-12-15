import assert from "node:assert/strict";
import { test } from "node:test";
import { hash } from "starknet";
import { CreditWorker } from "../src/services/creditWorker";
import type { CreditJob } from "../src/store/types";
import { harness, type Harness } from "./helpers";

const RECIPIENT = 0x123456n;
const TOKEN = 0xabcn;
const AMOUNT = 1000n;
const POOL = 0x999n;
const OP = `0x${"00".repeat(31)}01`;
const TX = "0xaaa";
const depositKey = hash.getSelectorFromName("Deposit");

function setup(): { h: Harness; worker: CreditWorker } {
  const h = harness();
  h.starknet.settlements.set(1n, { status: 1, assetId: 5n, representation: TOKEN, recipient: RECIPIENT, amount: AMOUNT });
  h.starknet.senders.set(TX, RECIPIENT);
  return { h, worker: new CreditWorker(h.deps) };
}

async function enqueue(h: Harness) {
  const now = Math.floor(h.clock.ms / 1000);
  const job: CreditJob = {
    operationId: OP, evmAddress: "0x" + "11".repeat(20), walletTransactionHash: TX, confirmationTransactionHash: null,
    status: "queued", attempts: 0, lastError: null, nextRunAt: now, leaseUntil: 0, createdAt: now, updatedAt: now,
  };
  await h.store.createCreditJob(job);
}

const goodReceipt = (finality: "ACCEPTED_ON_L2" | "ACCEPTED_ON_L1" = "ACCEPTED_ON_L1") => ({
  executionStatus: "SUCCEEDED" as const,
  finalityStatus: finality,
  events: [{ fromAddress: "0x" + POOL.toString(16), keys: [depositKey], data: ["0x" + TOKEN.toString(16), "0x" + AMOUNT.toString(16), "0x0"] }],
});

test("waits for L1 finality, then confirms once and completes", async () => {
  const { h, worker } = setup();
  await enqueue(h);
  h.starknet.receipts.set(TX, goodReceipt("ACCEPTED_ON_L2"));
  await worker.processDue();
  assert.equal((await h.store.getCreditJob(OP))?.status, "awaiting_finality");
  assert.equal(h.starknet.confirmed.length, 0);

  h.clock.ms += 60_000;
  h.starknet.receipts.set(TX, goodReceipt());
  await worker.processDue();
  const submitted = await h.store.getCreditJob(OP);
  assert.equal(submitted?.status, "confirmation_submitted");
  assert.equal(submitted?.confirmationTransactionHash, "0xc0ffee");
  assert.deepEqual(h.starknet.confirmed, [[1n, BigInt(TX)]]);

  h.clock.ms += 60_000;
  h.starknet.settlements.set(1n, { status: 2, assetId: 5n, representation: TOKEN, recipient: RECIPIENT, amount: AMOUNT });
  await worker.processDue();
  assert.equal((await h.store.getCreditJob(OP))?.status, "completed");
  assert.equal(h.starknet.confirmed.length, 1);
});

test("fails closed: wrong sender, missing event, or reverted tx are rejected without confirming", async () => {
  for (const mutate of [
    (h: Harness) => h.starknet.senders.set(TX, 0x1n),
    (h: Harness) => h.starknet.receipts.set(TX, { ...goodReceipt(), events: [] }),
    (h: Harness) => h.starknet.receipts.set(TX, { ...goodReceipt(), executionStatus: "REVERTED" }),
    (h: Harness) => h.starknet.receipts.set(TX, { ...goodReceipt(), events: [{ fromAddress: "0x1", keys: [depositKey], data: ["0x" + TOKEN.toString(16), "0x" + AMOUNT.toString(16)] }] }),
  ]) {
    const { h, worker } = setup();
    await enqueue(h);
    h.starknet.receipts.set(TX, goodReceipt());
    mutate(h);
    await worker.processDue();
    assert.equal((await h.store.getCreditJob(OP))?.status, "rejected");
    assert.equal(h.starknet.confirmed.length, 0);
  }
});

test("a leased job is not processed twice concurrently", async () => {
  const { h, worker } = setup();
  await enqueue(h);
  h.starknet.receipts.set(TX, goodReceipt());
  const [a, b] = await Promise.all([worker.processDue(), worker.processDue()]);
  assert.equal(a + b, 1);
  assert.equal(h.starknet.confirmed.length, 1);
});
