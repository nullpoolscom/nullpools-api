import { hexToBytes, keccak256, toBytes, type Address, type Hex } from "viem";

/**
 * Calldata for the Starknet ledger's `submit_order` (see starknet-ledger/src/ledger.cairo). Pure functions.
 * Mirrors web/apps/web/src/lib/starknet/ledgerCodec.ts, encoding side only.
 * Cairo serializes a ByteArray as: number of full 31-byte words, the words, the pending word, its length.
 */
const MASK_128 = (1n << 128n) - 1n;
const WORD = 31;

const felt = (v: bigint): string => `0x${v.toString(16)}`;
const u256Felts = (v: bigint): string[] => [felt(v & MASK_128), felt(v >> 128n)];
const bigOf = (bytes: Uint8Array): bigint => (bytes.length === 0 ? 0n : BigInt(`0x${Buffer.from(bytes).toString("hex")}`));

export function byteArrayFelts(bytes: Uint8Array): string[] {
  const full = Math.floor(bytes.length / WORD);
  const out = [felt(BigInt(full))];
  for (let i = 0; i < full; i++) out.push(felt(bigOf(bytes.subarray(i * WORD, (i + 1) * WORD))));
  const pending = bytes.subarray(full * WORD);
  out.push(felt(bigOf(pending)), felt(BigInt(pending.length)));
  return out;
}

export type LedgerOrderKind = "withdraw" | "swap" | "poolSwap" | "createMarket" | "addLiquidity" | "removeLiquidity" | "claimFees";

/** Must match the KIND_* constants in starknet-ledger/src/ledger.cairo. */
const KIND_CODE: Record<LedgerOrderKind, bigint> = {
  withdraw: 0n, swap: 1n, poolSwap: 2n, createMarket: 3n, addLiquidity: 4n, removeLiquidity: 5n, claimFees: 6n,
};

export interface LedgerOrderBody {
  kind: LedgerOrderKind;
  chainId: number;
  vault: Address;
  publicKey: Hex;
  signature: Hex;
  order: Record<string, string>;
  route?: { target: Address; data: Hex } | null;
}

/** Throws when the order would not fit in one Starknet event. */
export function submitOrderCalldata(b: LedgerOrderBody): string[] {
  const order = toBytes(JSON.stringify(b.order));
  const route = b.route ? new Uint8Array([...hexToBytes(b.route.target), ...hexToBytes(b.route.data)]) : new Uint8Array();
  if (order.length > 900) throw new Error("The order is too large for the ledger.");
  if (route.length > 3000) throw new Error("The swap route is too large for the ledger.");
  return [
    ...u256Felts(BigInt(b.order.account!)),
    felt(BigInt(b.chainId)),
    felt(BigInt(b.vault)),
    felt(KIND_CODE[b.kind]),
    ...u256Felts(BigInt(b.order.nonce!)),
    felt(BigInt(b.order.deadline!)),
    ...byteArrayFelts(order),
    ...byteArrayFelts(route),
    ...byteArrayFelts(hexToBytes(b.publicKey)),
    ...byteArrayFelts(hexToBytes(b.signature)),
  ];
}

/** Same id the ledger events carry: the hash of the signature. */
export const ledgerOrderId = (signature: Hex): Hex => keccak256(signature);
