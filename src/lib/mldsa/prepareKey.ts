// Copy of web/apps/web/src/lib/mldsa/*. Keep in sync: run scripts/check-mldsa-sync.sh from the repo root.
import { shake128, shake256 } from '@noble/hashes/sha3.js';
import { bytesToHex, keccak256, type Hex } from 'viem';

/**
 * Client-side port of prepare/prepare.py from fireblocks-labs/evm-ml-dsa-verifier (MIT).
 * Turns a 1312-byte ML-DSA-44 public key into the 20,545-byte blob the on-chain verifier reads.
 * The vault account id is keccak256(blob), so every user derives their own blob locally and never
 * has to trust a third party for it. Output is checked byte for byte against prepare.py in tests.
 */
const Q = 8380417;
const N = 256;
const D = 13;
const K = 4;
const L = 4;
const ZETA = 1753;
const GAMMA2 = Math.floor((Q - 1) / 88);

export const PK_SIZE = 1312;
export const BLOB_SIZE = 20545;

const mulmod = (a: number, b: number): number => Number((BigInt(a) * BigInt(b)) % BigInt(Q));
const powmod = (base: number, exp: number): number => {
  let result = 1;
  let b = base % Q;
  let e = exp;
  while (e > 0) {
    if (e & 1) result = mulmod(result, b);
    b = mulmod(b, b);
    e >>= 1;
  }
  return result;
};
const brv8 = (i: number): number => {
  let r = 0;
  for (let bit = 0; bit < 8; bit++) if (i & (1 << bit)) r |= 1 << (7 - bit);
  return r;
};
const ZETAS: number[] = Array.from({ length: 256 }, (_, i) => powmod(ZETA, brv8(i)));

function ntt(a: readonly number[]): number[] {
  const w = [...a];
  let m = 0;
  for (let length = 128; length >= 1; length >>= 1) {
    for (let start = 0; start < N; start += 2 * length) {
      m += 1;
      const z = ZETAS[m]!;
      for (let j = start; j < start + length; j++) {
        const t = mulmod(z, w[j + length]!);
        w[j + length] = (w[j]! - t + Q) % Q;
        w[j] = (w[j]! + t) % Q;
      }
    }
  }
  return w;
}

function rejNttPoly(seed: Uint8Array): number[] {
  let want = 3 * N + 96;
  for (;;) {
    const buf = shake128(seed, { dkLen: want });
    const out: number[] = [];
    for (let i = 0; i + 3 <= buf.length && out.length < N; i += 3) {
      const v = buf[i]! | (buf[i + 1]! << 8) | ((buf[i + 2]! & 0x7f) << 16);
      if (v < Q) out.push(v);
    }
    if (out.length === N) return out;
    want *= 2;
  }
}

function expandA(rho: Uint8Array): number[][][] {
  return Array.from({ length: K }, (_, i) =>
    Array.from({ length: L }, (_, j) => {
      const seed = new Uint8Array(rho.length + 2);
      seed.set(rho);
      seed[rho.length] = j;
      seed[rho.length + 1] = i;
      return rejNttPoly(seed);
    }),
  );
}

function pkDecode(pk: Uint8Array): { rho: Uint8Array; t1: number[][] } {
  if (pk.length !== PK_SIZE) throw new Error(`ML-DSA-44 public key must be ${PK_SIZE} bytes, got ${pk.length}`);
  const rho = pk.slice(0, 32);
  const t1: number[][] = [];
  for (let row = 0; row < K; row++) {
    const chunk = pk.slice(32 + row * 320, 32 + (row + 1) * 320);
    const coeffs: number[] = [];
    for (let i = 0; i < N; i++) {
      const bit = i * 10;
      const byte = bit >> 3;
      const shift = bit & 7;
      const raw = chunk[byte]! | (chunk[byte + 1]! << 8) | ((chunk[byte + 2] ?? 0) << 16);
      coeffs.push((raw >> shift) & 0x3ff);
    }
    t1.push(coeffs);
  }
  return { rho, t1 };
}

function compact32(coeffs: readonly number[], out: Uint8Array, offset: number): void {
  // 32 words of 8 x 32-bit fields. Coefficient 8w+s sits at bit 32*s, word serialised big-endian.
  for (let w = 0; w < 32; w++) {
    for (let s = 0; s < 8; s++) {
      const c = coeffs[8 * w + s]!;
      const base = offset + w * 32 + (7 - s) * 4; // field s occupies bytes [(7-s)*4, (7-s)*4+4) big-endian
      out[base] = (c >>> 24) & 0xff;
      out[base + 1] = (c >>> 16) & 0xff;
      out[base + 2] = (c >>> 8) & 0xff;
      out[base + 3] = c & 0xff;
    }
  }
}

/** The 20,545-byte data-contract blob for a 1312-byte ML-DSA-44 public key. */
export function prepareKeyBlob(pk: Uint8Array): Uint8Array {
  const { rho, t1 } = pkDecode(pk);
  const aHat = expandA(rho);
  const t1Hat = t1.map((row) => ntt(row.map((c) => mulmod(c, 1 << D))));
  const blob = new Uint8Array(BLOB_SIZE);
  blob[0] = 0;
  blob.set(shake256(pk, { dkLen: 64 }), 1);
  let off = 65;
  for (let i = 0; i < K; i++, off += 1024) compact32(t1Hat[i]!, blob, off);
  for (let i = 0; i < K; i++) for (let j = 0; j < L; j++, off += 1024) compact32(aHat[i]![j]!, blob, off);
  if (off !== BLOB_SIZE) throw new Error('internal: blob layout size mismatch');
  return blob;
}

/** Vault account id for a public key: keccak256 of the prepared blob. */
export function accountIdFor(pk: Uint8Array): Hex {
  return keccak256(bytesToHex(prepareKeyBlob(pk)));
}

/**
 * Conservative floor from the verifier's SAFETY.md (3.1, criterion i): refuse keys where fewer than half
 * of the t1 coefficients have a large centred lift. Keys from a normal keygen pass with overwhelming
 * probability. This is a floor, not a proof of genuineness; always derive keys from a seed you hold.
 */
export function looksDegenerate(pk: Uint8Array): boolean {
  const { t1 } = pkDecode(pk);
  let big = 0;
  for (const row of t1) {
    for (const v of row) {
      const t = (v << D) % Q;
      const lift = t > Q >> 1 ? t - Q : t;
      if (Math.abs(lift) > GAMMA2) big += 1;
    }
  }
  return big < (K * N) / 2;
}
