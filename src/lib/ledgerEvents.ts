import { bytesToHex, getAddress, hexToBytes, keccak256, toBytes, type Address, type Hex } from "viem";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  addLiquidityDigest, cancelDigest, claimFeesDigest, createMarketDigest, poolSwapDigest, removeLiquidityDigest, swapDigest, withdrawDigest,
} from "./mldsa/orders";
import { accountIdFor, looksDegenerate } from "./mldsa/prepareKey";
import type { LedgerOrderKind } from "./ledgerCodec";

/**
 * Reading side of the Starknet ledger: turns `OrderSubmitted` and `OrderCancelled` events back into orders and checks their signatures.
 * Mirrors web/apps/web/src/lib/starknet/ledgerCodec.ts and ledgerFeed.ts. Pure functions, no network.
 */
const MASK_250 = (1n << 250n) - 1n;
const MASK_128 = (1n << 128n) - 1n;
const WORD = 31;
type OrderKind = LedgerOrderKind;

export const felt = (v: bigint): string => `0x${v.toString(16)}`;
/** Starknet selector: keccak256 of the name, truncated to 250 bits. */
export const selectorOf = (name: string): string => felt(BigInt(keccak256(toBytes(name))) & MASK_250);
const u256Of = (low: string, high: string): bigint => BigInt(low) | (BigInt(high) << 128n);
const KIND_BY_CODE: OrderKind[] = ["withdraw", "swap", "poolSwap", "createMarket", "addLiquidity", "removeLiquidity", "claimFees"];

const be = (value: bigint, length: number): Uint8Array => {
  const out = new Uint8Array(length);
  let v = value;
  for (let i = length - 1; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
  if (v !== 0n) throw new Error('byte array word does not fit');
  return out;
};

export function parseByteArray(felts: readonly string[], at: number): { bytes: Uint8Array; next: number } {
  const need = (i: number): string => {
    const f = felts[i];
    if (f === undefined) throw new Error('event data is too short');
    return f;
  };
  const count = Number(BigInt(need(at)));
  if (!Number.isSafeInteger(count) || count < 0 || count > 4096) throw new Error('byte array is too long');
  const parts: Uint8Array[] = [];
  for (let i = 0; i < count; i++) parts.push(be(BigInt(need(at + 1 + i)), WORD));
  const pendingLen = Number(BigInt(need(at + 2 + count)));
  if (pendingLen >= WORD) throw new Error('bad pending word length');
  parts.push(be(BigInt(need(at + 1 + count)), pendingLen));
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { bytes.set(p, o); o += p.length; }
  return { bytes, next: at + 3 + count };
}

export interface RawEvent {
  keys: readonly string[];
  data: readonly string[];
}

export const EVENT_SELECTORS = {
  OrderSubmitted: selectorOf("OrderSubmitted"),
  OrderCancelled: selectorOf("OrderCancelled"),
  AccountRegistered: selectorOf("AccountRegistered"),
} as const;

const idHex = (v: bigint): Hex => `0x${v.toString(16).padStart(64, "0")}`;
const addressOf = (f: string): Address => getAddress(`0x${BigInt(f).toString(16).padStart(40, "0")}`);

function expectKeys(e: RawEvent, selector: string): void {
  const first = e.keys[0];
  if (first === undefined || BigInt(first) !== BigInt(selector)) throw new Error("not the expected event");
}

export interface LedgerOrder {
  /** Unique per order: the hash of its signature. */
  id: Hex;
  kind: OrderKind;
  chainId: number;
  vault: Address;
  account: Hex;
  publicKey: Hex;
  signature: Hex;
  order: Record<string, string>;
  route: { target: Address; data: Hex } | null;
  deadline: number;
}

export function parseOrderSubmitted(e: RawEvent): LedgerOrder {
  expectKeys(e, EVENT_SELECTORS.OrderSubmitted);
  const [, accLow, accHigh, chain] = e.keys;
  const d = e.data;
  if (accLow === undefined || accHigh === undefined || chain === undefined || d.length < 5) throw new Error("malformed OrderSubmitted event");
  const kindCode = Number(BigInt(d[1]!));
  const kind = KIND_BY_CODE[kindCode];
  if (kind === undefined) throw new Error("unknown order kind");
  let at = 5; // vault, kind, nonce(2), deadline
  const orderBytes = parseByteArray(d, at); at = orderBytes.next;
  const routeBytes = parseByteArray(d, at); at = routeBytes.next;
  const pk = parseByteArray(d, at); at = pk.next;
  const sig = parseByteArray(d, at);
  const order = JSON.parse(new TextDecoder().decode(orderBytes.bytes)) as Record<string, string>;
  const r = routeBytes.bytes;
  const signature = bytesToHex(sig.bytes);
  return {
    id: keccak256(signature),
    kind,
    chainId: Number(BigInt(chain)),
    vault: addressOf(d[0]!),
    account: idHex(u256Of(accLow, accHigh)),
    publicKey: bytesToHex(pk.bytes),
    signature,
    order,
    route: r.length > 20 ? { target: getAddress(bytesToHex(r.subarray(0, 20))), data: bytesToHex(r.subarray(20)) } : null,
    deadline: Number(BigInt(d[4]!)),
  };
}

export interface LedgerCancel {
  account: Hex;
  chainId: number;
  nonce: bigint;
  signature: Hex;
}

export function parseOrderCancelled(e: RawEvent): LedgerCancel {
  expectKeys(e, EVENT_SELECTORS.OrderCancelled);
  const [, accLow, accHigh, chain] = e.keys;
  if (accLow === undefined || accHigh === undefined || chain === undefined || e.data.length < 5) throw new Error("malformed OrderCancelled event");
  return {
    account: idHex(u256Of(accLow, accHigh)),
    chainId: Number(BigInt(chain)),
    nonce: u256Of(e.data[0]!, e.data[1]!),
    signature: bytesToHex(parseByteArray(e.data, 2).bytes),
  };
}

/** Checks what the vault will check, so junk posted to the ledger never costs the relayer a simulation. */
export function verifyLedgerOrder(o: LedgerOrder): boolean {
  try {
    const pk = hexToBytes(o.publicKey);
    if (looksDegenerate(pk) || accountIdFor(pk).toLowerCase() !== o.account.toLowerCase()) return false;
    const chainId = BigInt(o.chainId);
    const x = o.order;
    const b = (k: string) => BigInt(x[k]!);
    const tail = { relayerFee: b("relayerFee"), relayer: x.relayer as Address, nonce: b("nonce"), deadline: b("deadline") };
    const side = x.feeSide === undefined ? 0 : Number(b("feeSide"));
    const pair = { token0: x.token0 as Address, token1: x.token1 as Address };
    let digest: Hex;
    switch (o.kind) {
      case "withdraw":
        digest = withdrawDigest(chainId, o.vault, { account: o.account, token: x.token as Address, amount: b("amount"), to: x.to as Address, ...tail });
        break;
      case "swap":
        digest = swapDigest(chainId, o.vault, {
          account: o.account, tokenIn: x.tokenIn as Address, tokenOut: x.tokenOut as Address, amountIn: b("amountIn"),
          minOut: b("minOut"), routeHash: x.routeHash as Hex, ...tail,
        });
        break;
      case "poolSwap":
        digest = poolSwapDigest(chainId, o.vault, { account: o.account, tokenIn: x.tokenIn as Address, tokenOut: x.tokenOut as Address, amountIn: b("amountIn"), minOut: b("minOut"), ...tail });
        break;
      case "createMarket":
        digest = createMarketDigest(chainId, o.vault, { account: o.account, ...pair, amount0: b("amount0"), amount1: b("amount1"), feeSide: side, ...tail });
        break;
      case "addLiquidity":
        digest = addLiquidityDigest(chainId, o.vault, { account: o.account, ...pair, amount0Max: b("amount0Max"), amount1Max: b("amount1Max"), minShares: b("minShares"), feeSide: side, ...tail });
        break;
      case "removeLiquidity":
        digest = removeLiquidityDigest(chainId, o.vault, { account: o.account, ...pair, shares: b("shares"), min0: b("min0"), min1: b("min1"), feeSide: side, ...tail });
        break;
      case "claimFees":
        digest = claimFeesDigest(chainId, o.vault, { account: o.account, ...pair, feeSide: side, ...tail });
        break;
    }
    return ml_dsa44.verify(hexToBytes(o.signature), hexToBytes(digest), pk);
  } catch {
    return false;
  }
}

export function verifyLedgerCancel(c: LedgerCancel, order: LedgerOrder): boolean {
  try {
    const digest = cancelDigest(BigInt(order.chainId), order.vault, order.account, c.nonce);
    return ml_dsa44.verify(hexToBytes(c.signature), hexToBytes(digest), hexToBytes(order.publicKey));
  } catch {
    return false;
  }
}

