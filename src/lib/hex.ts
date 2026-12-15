export const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
export const BYTES32_PATTERN = /^0x[0-9a-fA-F]{64}$/;
export const FELT_PATTERN = /^0x[0-9a-fA-F]{1,64}$/;
export const SIGNATURE_PATTERN = /^0x[0-9a-fA-F]{130}$/;

export const U128_MAX = (1n << 128n) - 1n;
export const U256_MAX = (1n << 256n) - 1n;

export function toHex(value: bigint): string {
  if (value < 0n) throw new RangeError("negative values cannot be hex encoded");
  return `0x${value.toString(16)}`;
}

export function toBytes32Hex(value: bigint): string {
  if (value < 0n || value > U256_MAX) throw new RangeError("value does not fit in 32 bytes");
  return `0x${value.toString(16).padStart(64, "0")}`;
}

/** Split a u256 into the [low, high] felts Cairo expects in calldata. */
export function splitU256(value: bigint): [string, string] {
  if (value < 0n || value > U256_MAX) throw new RangeError("value does not fit in u256");
  return [toHex(value & U128_MAX), toHex(value >> 128n)];
}

export function joinU256(low: bigint, high: bigint): bigint {
  return (high << 128n) | low;
}

export function sameHexValue(left: string | bigint, right: string | bigint): boolean {
  return BigInt(left) === BigInt(right);
}

export function lower(value: string): string {
  return value.toLowerCase();
}
