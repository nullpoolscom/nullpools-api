import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { hexToBytes, isAddress, keccak256, type Address, type Hex } from "viem";
import { z } from "zod";
import type { Deps } from "../deps";
import { verifyLedgerOrder, type LedgerCancel, type LedgerOrder } from "../lib/ledgerEvents";
import type { OrderRow, Store } from "../store/types";
import { badRequest, conflict, notFound } from "../errors";
import { accountIdFor, looksDegenerate } from "../lib/mldsa/prepareKey";
import {
  addLiquidityDigest, claimFeesDigest, createMarketDigest, poolSwapDigest, removeLiquidityDigest, routeHashFor, swapDigest, withdrawDigest,
} from "../lib/mldsa/orders";

const hex = (bytes?: number) =>
  z.string().regex(bytes === undefined ? /^0x([0-9a-fA-F]{2})*$/ : new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`));
const address = z.string().refine((v) => isAddress(v, { strict: false }), "invalid address").transform((v) => v as Address);
const uint = z.string().regex(/^\d{1,78}$/).transform((v) => BigInt(v));

const common = {
  chainId: z.number().int().positive(),
  vault: address,
  publicKey: hex(1312),
  signature: hex(2420),
};

const withdrawSchema = z.object({
  kind: z.literal("withdraw"),
  ...common,
  order: z.object({
    account: hex(32), token: address, amount: uint, to: address, relayerFee: uint, relayer: address, nonce: uint, deadline: uint,
  }),
});

const swapSchema = z.object({
  kind: z.literal("swap"),
  ...common,
  order: z.object({
    account: hex(32), tokenIn: address, tokenOut: address, amountIn: uint, minOut: uint, routeHash: hex(32),
    relayerFee: uint, relayer: address, nonce: uint, deadline: uint,
  }),
  route: z.object({ target: address, data: hex() }),
});

const tail = { relayerFee: uint, relayer: address, nonce: uint, deadline: uint };
const feeSide = z.number().int().min(0).max(1);

const createMarketSchema = z.object({
  kind: z.literal("createMarket"),
  ...common,
  order: z.object({ account: hex(32), token0: address, token1: address, amount0: uint, amount1: uint, feeSide, ...tail }),
});
const addLiquiditySchema = z.object({
  kind: z.literal("addLiquidity"),
  ...common,
  order: z.object({ account: hex(32), token0: address, token1: address, amount0Max: uint, amount1Max: uint, minShares: uint, feeSide, ...tail }),
});
const removeLiquiditySchema = z.object({
  kind: z.literal("removeLiquidity"),
  ...common,
  order: z.object({ account: hex(32), token0: address, token1: address, shares: uint, min0: uint, min1: uint, feeSide, ...tail }),
});
const poolSwapSchema = z.object({
  kind: z.literal("poolSwap"),
  ...common,
  order: z.object({ account: hex(32), tokenIn: address, tokenOut: address, amountIn: uint, minOut: uint, ...tail }),
});
const claimFeesSchema = z.object({
  kind: z.literal("claimFees"),
  ...common,
  order: z.object({ account: hex(32), token0: address, token1: address, feeSide, ...tail }),
});

const submitSchema = z.discriminatedUnion("kind", [
  withdrawSchema, swapSchema, createMarketSchema, addLiquiditySchema, removeLiquiditySchema, poolSwapSchema, claimFeesSchema,
]);

export type OrderKind = z.infer<typeof submitSchema>["kind"];

export interface OrderRecord {
  id: Hex;
  kind: OrderKind;
  chainId: number;
  vault: Address;
  account: Hex;
  publicKey: Hex;
  signature: Hex;
  order: Record<string, string>;
  route: { target: Address; data: Hex } | null;
  relayerFee: string;
  /** value the fee cap is measured against, as a decimal string */
  notional: string;
  deadline: number;
  createdAt: number;
  /** unverified hint reported by relayers; clients must confirm the receipt themselves */
  reportedTx: Hex | null;
  /** open until the vault has used its nonce (executed), the owner cancels it, or the deadline passes */
  status: OrderStatus;
  /** when it was executed or cancelled, unix seconds */
  settledAt: number | null;
  /** where the book first saw it */
  source: "api" | "ledger";
}

export type OrderStatus = "open" | "executed" | "cancelled";

const MIN_LIFETIME_S = 30;
const MAX_LIFETIME_S = 7 * 24 * 3600;
const MAX_PER_ACCOUNT = 50;
const MAX_TOTAL = 5000;
/** Executed and cancelled orders stay listed this long, as history. */
const HISTORY_S = 7 * 24 * 3600;

const stringify = (o: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));

export class OrderBook {
  private readonly orders = new Map<Hex, OrderRecord>();

  constructor(private readonly deps: Pick<Deps, "config" | "now"> & { orderChains?: readonly number[]; vault?: Address; store?: Pick<Store, "saveOrder" | "loadOrders" | "deleteOrdersBefore"> & Partial<Pick<Store, "addKv">>; log?: (m: string) => void }) {}

  private nowS(): number {
    return Math.floor(this.deps.now() / 1000);
  }

  /** Loads the orders kept in the database, so a restart loses nothing. */
  async restore(): Promise<number> {
    if (!this.deps.store) return 0;
    const rows = await this.deps.store.loadOrders(this.nowS() - HISTORY_S);
    for (const r of rows) this.orders.set(r.id as Hex, r.record as OrderRecord);
    return rows.length;
  }

  private persist(o: OrderRecord): void {
    const store = this.deps.store;
    if (!store) return;
    const row: OrderRow = { id: o.id, chainId: o.chainId, vault: o.vault, account: o.account, nonce: o.order.nonce ?? "0", deadline: o.deadline, status: o.status, settledAt: o.settledAt, createdAt: o.createdAt, record: o };
    void store.saveOrder(row).catch((e) => this.deps.log?.(`order save failed: ${e instanceof Error ? e.message : e}`));
  }

  /** Running totals kept in the database, so the landing page can show them after old history is pruned. */
  private count(key: "feed" | "relayed" | "posted"): void {
    void this.deps.store?.addKv?.(`count:${key}`, 1).catch((e) => this.deps.log?.(`counter ${key} failed: ${e instanceof Error ? e.message : e}`));
  }

  /** What the book holds right now, to start the running totals on the first run. */
  tally(): { total: number; executed: number; fromLedger: number } {
    let executed = 0, fromLedger = 0;
    for (const o of this.orders.values()) { if (o.status === "executed") executed += 1; if (o.source === "ledger") fromLedger += 1; }
    return { total: this.orders.size, executed, fromLedger };
  }

  /** Open orders past their deadline drop out; settled ones stay for a week as history. */
  private sweep(): void {
    const now = this.nowS();
    for (const [id, o] of this.orders) {
      if (o.status === "open" ? o.deadline <= now : (o.settledAt ?? o.deadline) + HISTORY_S <= now) this.orders.delete(id);
    }
  }

  private openCount(): number {
    let n = 0;
    for (const o of this.orders.values()) if (o.status === "open") n += 1;
    return n;
  }

  private hasNonce(chainId: number, account: string, nonce: string): boolean {
    for (const o of this.orders.values()) if (o.chainId === chainId && o.account === account && o.order.nonce === nonce) return true;
    return false;
  }

  /** Open orders, for the settler. */
  open(): OrderRecord[] {
    this.sweep();
    return [...this.orders.values()].filter((o) => o.status === "open");
  }

  /** An order read back from the Starknet ledger. Signature and deadline are checked here; unknown chains and vaults are refused. */
  ingest(o: LedgerOrder): boolean {
    const chains = this.deps.orderChains ?? [];
    if (chains.length && !chains.includes(o.chainId)) return false;
    if (this.deps.vault && o.vault.toLowerCase() !== this.deps.vault.toLowerCase()) return false;
    const now = this.nowS();
    if (o.deadline <= now || !verifyLedgerOrder(o)) return false;
    const nonce = o.order.nonce;
    if (nonce === undefined || this.hasNonce(o.chainId, o.account, nonce)) return false;
    this.sweep();
    if (this.openCount() >= MAX_TOTAL) return false;
    const fee = o.order.relayerFee ?? "0";
    const record: OrderRecord = {
      id: o.id, kind: o.kind, chainId: o.chainId, vault: o.vault, account: o.account, publicKey: o.publicKey, signature: o.signature,
      order: o.order, route: o.route, relayerFee: fee, notional: "0", deadline: o.deadline, createdAt: now, reportedTx: null,
      status: "open", settledAt: null, source: "ledger",
    };
    this.orders.set(record.id, record);
    this.persist(record);
    this.count("feed");
    this.count("posted"); // it is on the ledger already: someone else posted it there
    return true;
  }

  /** The owner's signed cancel, read from the ledger. */
  cancel(c: LedgerCancel, check: (o: OrderRecord) => boolean): number {
    let n = 0;
    for (const o of this.orders.values()) {
      if (o.status !== "open" || o.account !== c.account || o.chainId !== c.chainId || o.order.nonce !== c.nonce.toString() || !check(o)) continue;
      this.settle(o, "cancelled", null);
      n += 1;
    }
    return n;
  }

  /** The vault used this order's nonce: it ran. The hash is a relayer's hint when there is one. */
  markExecuted(id: string, tx?: Hex | null): void {
    const o = this.orders.get(id as Hex);
    if (!o || o.status !== "open") return;
    this.settle(o, "executed", tx ?? null);
  }

  private settle(o: OrderRecord, status: OrderStatus, tx: Hex | null): void {
    o.status = status;
    o.settledAt = this.nowS();
    if (tx) o.reportedTx = tx;
    this.persist(o);
    if (status === "executed") this.count("relayed");
  }

  /** Housekeeping for the database: history older than a week goes. */
  async prune(): Promise<void> {
    await this.deps.store?.deleteOrdersBefore(this.nowS() - HISTORY_S).catch(() => undefined);
  }

  submit(raw: unknown): OrderRecord {
    const parsed = submitSchema.safeParse(raw);
    if (!parsed.success) throw badRequest(`Invalid order: ${parsed.error.issues[0]?.message ?? "malformed"}`);
    const input = parsed.data;
    const chains = this.deps.orderChains ?? [];
    if (chains.length && !chains.includes(input.chainId)) throw badRequest("This chain is not supported.");
    if (this.deps.vault && input.vault.toLowerCase() !== this.deps.vault.toLowerCase()) throw badRequest("Unknown vault address.");

    const o = input.order;
    // The amount the 1% relayer-fee cap is measured against. Remove-liquidity and claim orders take the
    // fee out of proceeds that only the vault knows, so the vault enforces the cap there (notional 0 = unknown).
    let notional: bigint;
    switch (input.kind) {
      case "withdraw": notional = input.order.amount; break;
      case "swap":
      case "poolSwap": notional = input.order.amountIn; break;
      case "createMarket": notional = input.order.feeSide === 0 ? input.order.amount0 : input.order.amount1; break;
      case "addLiquidity": notional = input.order.feeSide === 0 ? input.order.amount0Max : input.order.amount1Max; break;
      case "removeLiquidity":
      case "claimFees": notional = 0n; break;
    }
    if (input.kind !== "removeLiquidity" && input.kind !== "claimFees") {
      if (notional === 0n) throw badRequest("The order amount must be greater than zero.");
      if (o.relayerFee * 10_000n > notional * 100n) throw badRequest("The relayer fee exceeds 1% of the order.");
    }
    if ((input.kind === "createMarket" || input.kind === "addLiquidity" || input.kind === "removeLiquidity" || input.kind === "claimFees")
      && input.order.token0.toLowerCase() >= input.order.token1.toLowerCase()) {
      throw badRequest("token0 must sort below token1.");
    }
    const now = this.nowS();
    const deadline = Number(o.deadline);
    if (!Number.isSafeInteger(deadline) || deadline < now + MIN_LIFETIME_S) throw badRequest("The order deadline is too soon.");
    if (deadline > now + MAX_LIFETIME_S) throw badRequest("The order deadline is too far away.");

    if (input.kind === "swap" && routeHashFor(input.route.target, input.route.data as Hex) !== input.order.routeHash) {
      throw badRequest("The route does not match the signed route hash.");
    }

    const pk = hexToBytes(input.publicKey as Hex);
    if (looksDegenerate(pk)) throw badRequest("The public key is not acceptable.");
    if (accountIdFor(pk).toLowerCase() !== o.account.toLowerCase()) throw badRequest("The public key does not match the account.");

    const chainId = BigInt(input.chainId);
    const acct = o.account as Hex;
    let digest: Hex;
    switch (input.kind) {
      case "withdraw": digest = withdrawDigest(chainId, input.vault, { ...input.order, account: acct }); break;
      case "swap": digest = swapDigest(chainId, input.vault, { ...input.order, account: acct, routeHash: input.order.routeHash as Hex }); break;
      case "poolSwap": digest = poolSwapDigest(chainId, input.vault, { ...input.order, account: acct }); break;
      case "createMarket": digest = createMarketDigest(chainId, input.vault, { ...input.order, account: acct }); break;
      case "addLiquidity": digest = addLiquidityDigest(chainId, input.vault, { ...input.order, account: acct }); break;
      case "removeLiquidity": digest = removeLiquidityDigest(chainId, input.vault, { ...input.order, account: acct }); break;
      case "claimFees": digest = claimFeesDigest(chainId, input.vault, { ...input.order, account: acct }); break;
    }
    if (!ml_dsa44.verify(hexToBytes(input.signature as Hex), hexToBytes(digest), pk)) throw badRequest("The signature is not valid.");

    this.sweep();
    const id = keccak256(digest);
    if (this.orders.has(id) || this.hasNonce(input.chainId, o.account, String(o.nonce))) throw conflict("This order was already submitted.");
    if (this.openCount() >= MAX_TOTAL) throw conflict("The order book is full. Try again shortly.");
    let mine = 0;
    for (const existing of this.orders.values()) if (existing.account === o.account && existing.status === "open") mine += 1;
    if (mine >= MAX_PER_ACCOUNT) throw conflict("This account has too many open orders.");

    const record: OrderRecord = {
      id,
      kind: input.kind,
      chainId: input.chainId,
      vault: input.vault,
      account: o.account as Hex,
      publicKey: input.publicKey as Hex,
      signature: input.signature as Hex,
      order: stringify(o),
      route: input.kind === "swap" ? { target: input.route.target, data: input.route.data as Hex } : null,
      relayerFee: String(o.relayerFee),
      notional: String(notional),
      deadline,
      createdAt: now,
      reportedTx: null,
      status: "open",
      settledAt: null,
      source: "api",
    };
    this.orders.set(id, record);
    this.persist(record);
    this.count("feed");
    return record;
  }

  list(chainId: number | undefined, vault?: string, limit = 100, status: OrderStatus | "all" = "open"): OrderRecord[] {
    this.sweep();
    const out: OrderRecord[] = [];
    for (const o of this.orders.values()) {
      if ((chainId !== undefined && o.chainId !== chainId) || (status !== "all" && o.status !== status)) continue;
      if (vault && o.vault.toLowerCase() !== vault.toLowerCase()) continue;
      out.push(o);
      if (out.length >= limit) break;
    }
    // most profitable first: highest fee as a share of nothing known to the server, so fee amount then age
    return out.sort((a, b) => (BigInt(b.relayerFee) > BigInt(a.relayerFee) ? 1 : BigInt(b.relayerFee) < BigInt(a.relayerFee) ? -1 : a.createdAt - b.createdAt));
  }

  get(id: string): OrderRecord {
    this.sweep();
    const found = this.orders.get(id as Hex);
    if (!found) throw notFound("Order not found.");
    return found;
  }

  reportTx(id: string, txHash: unknown): OrderRecord {
    const order = this.get(id);
    if (typeof txHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw badRequest("Invalid transaction hash.");
    order.reportedTx = txHash as Hex;
    this.persist(order);
    return order;
  }
}
