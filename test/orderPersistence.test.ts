import assert from "node:assert/strict";
import { test } from "node:test";
import { bytesToHex, getAddress, hexToBytes, keccak256, toBytes } from "viem";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { accountFromSeed, withdrawDigest, ZERO_ADDRESS } from "../src/lib/mldsa/orders";
import { byteArrayFelts } from "../src/lib/ledgerCodec";
import { EVENT_SELECTORS, felt } from "../src/lib/ledgerEvents";
import { LedgerIndexer } from "../src/services/ledgerIndexer";
import { OrderSettler } from "../src/services/orderSettler";
import { OrderBook } from "../src/services/orders";
import { MemoryStore } from "../src/store/memory";

const VAULT = "0x00000000000000000000000000000000000000aa" as const;
const USER = "0x00000000000000000000000000000000000000bb" as const;
const CHAIN = 8453;
const LEDGER = "0x02e783bb4048cc218c921ad426f479ebf3b29c6091e1cc32b00e93f537d688e1";
const clock = { ms: 1_800_000_000_000 };
const seed = new Uint8Array(32).fill(11);
const keypair = ml_dsa44.keygen(seed);
const acct = accountFromSeed(seed);
const nowS = () => Math.floor(clock.ms / 1000);

function signed(nonce: bigint) {
  const order = { account: acct.accountId, token: ZERO_ADDRESS, amount: 1_000_000n, to: USER, relayerFee: 5_000n, relayer: ZERO_ADDRESS, nonce, deadline: BigInt(nowS() + 3600) };
  const signature = acct.sign(withdrawDigest(BigInt(CHAIN), VAULT, order));
  const strings = Object.fromEntries(Object.entries(order).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])) as Record<string, string>;
  return { order, strings, signature, publicKey: bytesToHex(keypair.publicKey) };
}
const body = (nonce: bigint) => {
  const s = signed(nonce);
  return { kind: "withdraw", chainId: CHAIN, vault: VAULT, publicKey: s.publicKey, signature: s.signature, order: s.strings };
};
const newBook = (store: MemoryStore) => new OrderBook({ config: {} as never, now: () => clock.ms, orderChains: [CHAIN], vault: VAULT, store });
const settled = () => new Promise((r) => setTimeout(r, 5));

test("orders survive a restart: a new book restores them from the store", async () => {
  const store = new MemoryStore();
  const a = newBook(store);
  const rec = a.submit(body(1n));
  await settled();
  const b = newBook(store);
  assert.equal(await b.restore(), 1);
  assert.equal(b.get(rec.id).status, "open");
  assert.equal(b.list(CHAIN).length, 1);
});

test("an executed order leaves the open list and stays as history, including after a restart", async () => {
  const store = new MemoryStore();
  const a = newBook(store);
  const rec = a.submit(body(2n));
  a.markExecuted(rec.id, ("0x" + "ab".repeat(32)) as `0x${string}`);
  await settled();
  assert.equal(a.list(CHAIN).length, 0);
  assert.equal(a.list(CHAIN, undefined, 100, "executed").length, 1);
  assert.equal(a.get(rec.id).reportedTx, "0x" + "ab".repeat(32));
  const b = newBook(store);
  await b.restore();
  assert.equal(b.list(CHAIN).length, 0);
  assert.equal(b.list(CHAIN, undefined, 100, "executed")[0]!.settledAt, nowS());
  assert.equal(b.list(CHAIN, undefined, 100, "all").length, 1);
});

test("history is dropped after a week, open orders after their deadline", () => {
  const book = newBook(new MemoryStore());
  const done = book.submit(body(3n));
  book.markExecuted(done.id);
  book.submit(body(4n));
  clock.ms += 3700 * 1000;
  assert.equal(book.list(CHAIN, undefined, 100, "all").length, 1); // the open one expired, the executed one is history
  clock.ms += 8 * 24 * 3600 * 1000;
  assert.equal(book.list(CHAIN, undefined, 100, "all").length, 0);
  clock.ms -= 8 * 24 * 3600 * 1000 + 3700 * 1000;
});

test("the settler marks an order executed once the vault has used its nonce", async () => {
  const book = newBook(new MemoryStore());
  const used = book.submit(body(5n));
  const unused = book.submit(body(6n));
  const settler = new OrderSettler({ book, now: () => clock.ms, read: async (_c, _v, _a, nonce) => nonce === 5n });
  assert.equal(await settler.tick(), 1);
  assert.equal(book.get(used.id).status, "executed");
  assert.equal(book.get(unused.id).status, "open");
  assert.equal(book.list(CHAIN).length, 1);
});

test("the settler leaves orders open when the chain cannot be reached", async () => {
  const book = newBook(new MemoryStore());
  const rec = book.submit(body(7n));
  const settler = new OrderSettler({ book, now: () => clock.ms, read: async () => { throw new Error("down"); } });
  assert.equal(await settler.tick(), 0);
  assert.equal(book.get(rec.id).status, "open");
});

function submittedEvent(nonce: bigint, block: number) {
  const s = signed(nonce);
  const acc = BigInt(acct.accountId);
  const mask = (1n << 128n) - 1n;
  const u256 = (v: bigint) => [felt(v & mask), felt(v >> 128n)];
  return {
    block_number: block,
    keys: [EVENT_SELECTORS.OrderSubmitted, ...u256(acc), felt(BigInt(CHAIN))],
    data: [
      felt(BigInt(VAULT)), felt(0n), ...u256(nonce), felt(BigInt(s.order.deadline)),
      ...byteArrayFelts(toBytes(JSON.stringify(s.strings))), ...byteArrayFelts(new Uint8Array()),
      ...byteArrayFelts(hexToBytes(s.publicKey as `0x${string}`)), ...byteArrayFelts(hexToBytes(s.signature)),
    ],
  };
}

test("the indexer reads orders from the ledger once, stores them, and does not add them twice", async () => {
  const store = new MemoryStore();
  const book = newBook(store);
  const calls: string[] = [];
  const events = [submittedEvent(8n, 100), submittedEvent(9n, 101)];
  const rpc = (async (method: string, params: unknown[]) => {
    calls.push(method);
    if (method === "starknet_blockNumber") return 500;
    const keys = (params[0] as { keys: string[][] }).keys[0]![0];
    return { events: keys === EVENT_SELECTORS.OrderSubmitted ? events : [] };
  }) as never;
  const indexer = new LedgerIndexer({ rpc, ledger: LEDGER, book, store, lookbackBlocks: 1000 });
  assert.equal(await indexer.tick(), 2);
  assert.equal(book.list(CHAIN).length, 2);
  assert.equal(book.list(CHAIN)[0]!.source, "ledger");
  assert.equal(await store.getIndexCursor(`ledger:${LEDGER}`), 101);
  assert.equal(await indexer.tick(), 0); // same events again: nothing new
  assert.equal(book.list(CHAIN).length, 2);
});

test("an order posted through the API and read back from the ledger is one order", async () => {
  const store = new MemoryStore();
  const book = newBook(store);
  book.submit(body(10n));
  const rpc = (async (method: string, params: unknown[]) => {
    if (method === "starknet_blockNumber") return 500;
    return { events: (params[0] as { keys: string[][] }).keys[0]![0] === EVENT_SELECTORS.OrderSubmitted ? [submittedEvent(10n, 120)] : [] };
  }) as never;
  const indexer = new LedgerIndexer({ rpc, ledger: LEDGER, book, store, lookbackBlocks: 1000 });
  assert.equal(await indexer.tick(), 0);
  assert.equal(book.list(CHAIN).length, 1);
});

test("junk on the ledger is ignored: wrong chain, wrong vault, bad signature", async () => {
  const store = new MemoryStore();
  const book = newBook(store);
  const bad = submittedEvent(11n, 130);
  bad.data[bad.data.length - 3] = felt(1n); // corrupts the signature bytes
  const wrongChain = submittedEvent(12n, 131);
  wrongChain.keys[3] = felt(1n);
  const rpc = (async (method: string, params: unknown[]) => {
    if (method === "starknet_blockNumber") return 500;
    return { events: (params[0] as { keys: string[][] }).keys[0]![0] === EVENT_SELECTORS.OrderSubmitted ? [bad, wrongChain] : [] };
  }) as never;
  const indexer = new LedgerIndexer({ rpc, ledger: LEDGER, book, store, lookbackBlocks: 1000 });
  assert.equal(await indexer.tick(), 0);
  assert.equal(book.list(CHAIN, undefined, 100, "all").length, 0);
});

test("listing without a chain returns the orders of every chain", () => {
  const book = new OrderBook({ config: {} as never, now: () => clock.ms, orderChains: [CHAIN, 1], vault: VAULT });
  book.submit(body(40n));
  const other = signed(41n);
  const sig = acct.sign(withdrawDigest(1n, VAULT, other.order));
  book.submit({ kind: "withdraw", chainId: 1, vault: VAULT, publicKey: other.publicKey, signature: sig, order: other.strings });
  assert.equal(book.list(undefined).length, 2);
  assert.equal(book.list(1).length, 1);
});
