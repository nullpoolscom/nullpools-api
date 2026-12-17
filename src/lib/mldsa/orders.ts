// Copy of web/apps/web/src/lib/mldsa/*. Keep in sync: run scripts/check-mldsa-sync.sh from the repo root.
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { bytesToHex, encodeAbiParameters, hexToBytes, keccak256, parseAbiParameters, toBytes, type Address, type Hex } from 'viem';
import { accountIdFor, looksDegenerate, prepareKeyBlob } from './prepareKey';

/** Digests must stay byte-identical to NullpoolsVault.sol. Cross-checked against the contract in evm/test-js/e2e. */
export const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';

const WITHDRAW_TYPEHASH = keccak256(
  toBytes(
    'Withdraw(uint256 chainId,address vault,bytes32 account,address token,uint256 amount,address to,uint256 relayerFee,address relayer,uint256 nonce,uint256 deadline)',
  ),
);
const SWAP_TYPEHASH = keccak256(
  toBytes(
    'Swap(uint256 chainId,address vault,bytes32 account,address tokenIn,address tokenOut,uint256 amountIn,uint256 minOut,bytes32 routeHash,uint256 relayerFee,address relayer,uint256 nonce,uint256 deadline)',
  ),
);

export interface WithdrawOrder {
  account: Hex;
  token: Address;
  amount: bigint;
  to: Address;
  relayerFee: bigint;
  relayer: Address;
  nonce: bigint;
  deadline: bigint;
}

export interface SwapOrder {
  account: Hex;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  minOut: bigint;
  routeHash: Hex;
  relayerFee: bigint;
  relayer: Address;
  nonce: bigint;
  deadline: bigint;
}

export function withdrawDigest(chainId: bigint, vault: Address, o: WithdrawOrder): Hex {
  return keccak256(
    encodeAbiParameters(
      parseAbiParameters('bytes32, uint256, address, bytes32, address, uint256, address, uint256, address, uint256, uint256'),
      [WITHDRAW_TYPEHASH, chainId, vault, o.account, o.token, o.amount, o.to, o.relayerFee, o.relayer, o.nonce, o.deadline],
    ),
  );
}

export function swapDigest(chainId: bigint, vault: Address, o: SwapOrder): Hex {
  return keccak256(
    encodeAbiParameters(
      parseAbiParameters(
        'bytes32, uint256, address, bytes32, address, address, uint256, uint256, bytes32, uint256, address, uint256, uint256',
      ),
      [SWAP_TYPEHASH, chainId, vault, o.account, o.tokenIn, o.tokenOut, o.amountIn, o.minOut, o.routeHash, o.relayerFee, o.relayer, o.nonce, o.deadline],
    ),
  );
}

/** keccak256(abi.encode(target, data)), the value the user signs as `routeHash`. */
export function routeHashFor(target: Address, data: Hex): Hex {
  return keccak256(encodeAbiParameters(parseAbiParameters('address, bytes'), [target, data]));
}

export function cancelDigest(chainId: bigint, vault: Address, account: Hex, nonce: bigint): Hex {
  return keccak256(
    encodeAbiParameters(parseAbiParameters('string, uint256, address, bytes32, uint256'), ['NullpoolsCancel', chainId, vault, account, nonce]),
  );
}

const typehash = (sig: string): Hex => keccak256(toBytes(sig));
const CREATE_MARKET_TYPEHASH = typehash(
  'CreateMarket(uint256 chainId,address vault,bytes32 account,address token0,address token1,uint256 amount0,uint256 amount1,uint8 feeSide,uint256 relayerFee,address relayer,uint256 nonce,uint256 deadline)',
);
const ADD_LIQUIDITY_TYPEHASH = typehash(
  'AddLiquidity(uint256 chainId,address vault,bytes32 account,address token0,address token1,uint256 amount0Max,uint256 amount1Max,uint256 minShares,uint8 feeSide,uint256 relayerFee,address relayer,uint256 nonce,uint256 deadline)',
);
const REMOVE_LIQUIDITY_TYPEHASH = typehash(
  'RemoveLiquidity(uint256 chainId,address vault,bytes32 account,address token0,address token1,uint256 shares,uint256 min0,uint256 min1,uint8 feeSide,uint256 relayerFee,address relayer,uint256 nonce,uint256 deadline)',
);
const POOL_SWAP_TYPEHASH = typehash(
  'PoolSwap(uint256 chainId,address vault,bytes32 account,address tokenIn,address tokenOut,uint256 amountIn,uint256 minOut,uint256 relayerFee,address relayer,uint256 nonce,uint256 deadline)',
);
const CLAIM_FEES_TYPEHASH = typehash(
  'ClaimFees(uint256 chainId,address vault,bytes32 account,address token0,address token1,uint8 feeSide,uint256 relayerFee,address relayer,uint256 nonce,uint256 deadline)',
);

/** Fields every pool order ends with. */
interface Tail { relayerFee: bigint; relayer: Address; nonce: bigint; deadline: bigint }

/** Token0 must sort below token1 (native = zero address sorts first); the vault reverts otherwise. */
export interface CreateMarketOrder extends Tail {
  account: Hex; token0: Address; token1: Address; amount0: bigint; amount1: bigint; feeSide: number;
}
export interface AddLiquidityOrder extends Tail {
  account: Hex; token0: Address; token1: Address; amount0Max: bigint; amount1Max: bigint; minShares: bigint; feeSide: number;
}
export interface RemoveLiquidityOrder extends Tail {
  account: Hex; token0: Address; token1: Address; shares: bigint; min0: bigint; min1: bigint; feeSide: number;
}
export interface PoolSwapOrder extends Tail {
  account: Hex; tokenIn: Address; tokenOut: Address; amountIn: bigint; minOut: bigint;
}
export interface ClaimFeesOrder extends Tail {
  account: Hex; token0: Address; token1: Address; feeSide: number;
}

export function createMarketDigest(chainId: bigint, vault: Address, o: CreateMarketOrder): Hex {
  return keccak256(encodeAbiParameters(
    parseAbiParameters('bytes32, uint256, address, bytes32, address, address, uint256, uint256, uint8, uint256, address, uint256, uint256'),
    [CREATE_MARKET_TYPEHASH, chainId, vault, o.account, o.token0, o.token1, o.amount0, o.amount1, o.feeSide, o.relayerFee, o.relayer, o.nonce, o.deadline],
  ));
}

export function addLiquidityDigest(chainId: bigint, vault: Address, o: AddLiquidityOrder): Hex {
  return keccak256(encodeAbiParameters(
    parseAbiParameters('bytes32, uint256, address, bytes32, address, address, uint256, uint256, uint256, uint8, uint256, address, uint256, uint256'),
    [ADD_LIQUIDITY_TYPEHASH, chainId, vault, o.account, o.token0, o.token1, o.amount0Max, o.amount1Max, o.minShares, o.feeSide, o.relayerFee, o.relayer, o.nonce, o.deadline],
  ));
}

export function removeLiquidityDigest(chainId: bigint, vault: Address, o: RemoveLiquidityOrder): Hex {
  return keccak256(encodeAbiParameters(
    parseAbiParameters('bytes32, uint256, address, bytes32, address, address, uint256, uint256, uint256, uint8, uint256, address, uint256, uint256'),
    [REMOVE_LIQUIDITY_TYPEHASH, chainId, vault, o.account, o.token0, o.token1, o.shares, o.min0, o.min1, o.feeSide, o.relayerFee, o.relayer, o.nonce, o.deadline],
  ));
}

export function poolSwapDigest(chainId: bigint, vault: Address, o: PoolSwapOrder): Hex {
  return keccak256(encodeAbiParameters(
    parseAbiParameters('bytes32, uint256, address, bytes32, address, address, uint256, uint256, uint256, address, uint256, uint256'),
    [POOL_SWAP_TYPEHASH, chainId, vault, o.account, o.tokenIn, o.tokenOut, o.amountIn, o.minOut, o.relayerFee, o.relayer, o.nonce, o.deadline],
  ));
}

export function claimFeesDigest(chainId: bigint, vault: Address, o: ClaimFeesOrder): Hex {
  return keccak256(encodeAbiParameters(
    parseAbiParameters('bytes32, uint256, address, bytes32, address, address, uint8, uint256, address, uint256, uint256'),
    [CLAIM_FEES_TYPEHASH, chainId, vault, o.account, o.token0, o.token1, o.feeSide, o.relayerFee, o.relayer, o.nonce, o.deadline],
  ));
}

/** poolId = keccak256(abi.encode(token0, token1)), token0 < token1. Same as the vault's `poolId`. */
export function poolIdFor(a: Address, b: Address): Hex {
  const [t0, t1] = a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a];
  return keccak256(encodeAbiParameters(parseAbiParameters('address, address'), [t0, t1]));
}

export interface ShadowAccount {
  /** keccak256 of the prepared key blob; the account id used in the vault on every chain. */
  accountId: Hex;
  publicKey: Uint8Array;
  /** 20,545-byte blob sent with the first action so a relayer can register the key. */
  keyBlob: Hex;
  sign: (digest: Hex) => Hex;
  /** A secp256k1 private key for a one-time wallet, derived from the seed. The same label always gives the same key. */
  derive: (label: string) => Hex;
}

/** Derive the account from a 32-byte seed. The seed is the only secret; back it up. */
export function accountFromSeed(seed: Uint8Array): ShadowAccount {
  if (seed.length !== 32) throw new Error('seed must be 32 bytes');
  const keep = seed.slice();
  const { publicKey, secretKey } = ml_dsa44.keygen(seed);
  if (looksDegenerate(publicKey)) throw new Error('derived key failed the degenerate-key floor');
  return {
    accountId: accountIdFor(publicKey),
    publicKey,
    keyBlob: bytesToHex(prepareKeyBlob(publicKey)),
    sign: (digest) => bytesToHex(ml_dsa44.sign(hexToBytes(digest), secretKey)),
    derive: (label) => keccak256(bytesToHex(new Uint8Array([...keep, ...toBytes(`nullpools/route/v1/${label}`)]))),
  };
}

export function randomSeed(): Uint8Array {
  const seed = new Uint8Array(32);
  crypto.getRandomValues(seed);
  return seed;
}
