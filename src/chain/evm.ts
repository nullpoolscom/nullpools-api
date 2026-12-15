import {
  createPublicClient,
  defineChain,
  getAddress,
  http,
  keccak256,
  parseAbi,
  toHex as viemToHex,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import type { Config } from "../config";
import { ROBINHOOD_CHAIN_ID } from "../config";
import { ApiError, unavailable } from "../errors";

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export interface MarketInfo {
  currency0: string;
  currency1: string;
  assetId0: string;
  assetId1: string;
  hook: string;
  creator: string;
  poolFee: number;
  tickSpacing: number;
  registeredAtBlock: bigint;
  active: boolean;
}

export interface VaultAsset {
  originalToken: string;
  starknetRepresentation: string;
  decimals: number;
  enabled: boolean;
  registered: boolean;
}

export interface TokenMetadata {
  name: string;
  symbol: string;
  decimals: number;
}

export interface EvmChain {
  readonly rpcConfigured: boolean;
  readonly routerConfigured: boolean;
  readonly registryConfigured: boolean;
  /** Reads Router.starknetRecipientForWallet. Returns 0n when the wallet has no mapping. */
  getStarknetRecipient(wallet: string): Promise<bigint>;
  /** Returns null when the pool is not registered. */
  getMarket(poolId: string): Promise<MarketInfo | null>;
  getVaultAsset(assetId: string): Promise<VaultAsset | null>;
  getTokenMetadata(token: string): Promise<TokenMetadata>;
  /** Verifies a successful transaction that emitted PoolInitialized for this pool. */
  verifyPoolCreation(transactionHash: string, poolId: string): Promise<{ creator: string } | null>;
}

const routerAbi = parseAbi(["function starknetRecipientForWallet(address wallet) view returns (bytes32)"]);

const registryAbi = parseAbi([
  "struct Market { address currency0; address currency1; bytes32 assetId0; bytes32 assetId1; address hook; address creator; uint24 poolFee; int24 tickSpacing; uint48 registeredAtBlock; bool active; }",
  "function getMarket(bytes32 poolId) view returns (Market)",
]);

const vaultAbi = parseAbi([
  "function assets(bytes32 assetId) view returns (address originalToken, bytes32 starknetRepresentation, uint8 decimals, bool enabled, bool registered)",
]);

const erc20Abi = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

const POOL_INITIALIZED_TOPIC = keccak256(
  viemToHex("PoolInitialized(bytes32,address,address,address,uint24,int24,uint160)"),
);

export const robinhoodChain = defineChain({
  id: ROBINHOOD_CHAIN_ID,
  name: "Robinhood Chain",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [] } },
});

export class ViemEvmChain implements EvmChain {
  readonly rpcConfigured: boolean;
  readonly routerConfigured: boolean;
  readonly registryConfigured: boolean;
  private client: PublicClient | null = null;

  constructor(private readonly config: Config) {
    this.rpcConfigured = true;
    this.routerConfigured = Boolean(config.NULLPOOLS_ROUTER);
    this.registryConfigured = Boolean(config.NULLPOOLS_MARKET_REGISTRY);
  }

  private publicClient(): PublicClient {
    if (this.client) return this.client;
    const url = this.config.ROBINHOOD_RPC_URL;
    this.client = createPublicClient({
      chain: robinhoodChain,
      transport: http(url, { timeout: 15_000, retryCount: 1 }),
    });
    return this.client;
  }

  private wrap<T>(operation: () => Promise<T>): Promise<T> {
    return operation().catch((error: unknown) => {
      if (error instanceof ApiError) throw error;
      throw unavailable("Robinhood Chain could not be read right now.");
    });
  }

  async getStarknetRecipient(wallet: string) {
    const router = this.config.NULLPOOLS_ROUTER;
    if (!router) throw unavailable("The Robinhood router address is not configured.");
    return await this.wrap(async () => {
      const value = await this.publicClient().readContract({
        address: getAddress(router),
        abi: routerAbi,
        functionName: "starknetRecipientForWallet",
        args: [getAddress(wallet)],
      });
      return BigInt(value);
    });
  }

  async getMarket(poolId: string) {
    const registry = this.config.NULLPOOLS_MARKET_REGISTRY;
    if (!registry) throw unavailable("The market registry address is not configured.");
    return await this.wrap(async () => {
      const market = await this.publicClient().readContract({
        address: getAddress(registry),
        abi: registryAbi,
        functionName: "getMarket",
        args: [poolId as Hex],
      });
      if (BigInt(market.registeredAtBlock) === 0n) return null;
      return {
        currency0: market.currency0,
        currency1: market.currency1,
        assetId0: market.assetId0,
        assetId1: market.assetId1,
        hook: market.hook,
        creator: market.creator,
        poolFee: Number(market.poolFee),
        tickSpacing: Number(market.tickSpacing),
        registeredAtBlock: BigInt(market.registeredAtBlock),
        active: market.active,
      };
    });
  }

  async getVaultAsset(assetId: string) {
    const vault = this.config.NULLPOOLS_CROSS_CHAIN_VAULT;
    if (!vault) return null;
    return await this.wrap(async () => {
      const [originalToken, starknetRepresentation, decimals, enabled, registered] =
        await this.publicClient().readContract({
          address: getAddress(vault),
          abi: vaultAbi,
          functionName: "assets",
          args: [assetId as Hex],
        });
      return { originalToken, starknetRepresentation, decimals: Number(decimals), enabled, registered };
    });
  }

  async getTokenMetadata(token: string): Promise<TokenMetadata> {
    if (token.toLowerCase() === ZERO_ADDRESS) return { name: "Ether", symbol: "ETH", decimals: 18 };
    return await this.wrap(async () => {
      const address = getAddress(token) as Address;
      const client = this.publicClient();
      const [name, symbol, decimals] = await Promise.all([
        client.readContract({ address, abi: erc20Abi, functionName: "name" }),
        client.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
        client.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
      ]);
      return { name, symbol, decimals: Number(decimals) };
    });
  }

  async verifyPoolCreation(transactionHash: string, poolId: string) {
    const factory = this.config.NULLPOOLS_FACTORY;
    if (!factory) throw unavailable("The pool factory address is not configured.");
    return await this.wrap(async () => {
      let receipt;
      try {
        receipt = await this.publicClient().getTransactionReceipt({ hash: transactionHash as Hex });
      } catch {
        return null; // not mined yet or unknown
      }
      if (receipt.status !== "success") return null;
      const log = receipt.logs.find((entry) => (
        entry.address.toLowerCase() === factory.toLowerCase()
        && entry.topics[0] === POOL_INITIALIZED_TOPIC
        && entry.topics[1]?.toLowerCase() === poolId.toLowerCase()
      ));
      const creatorTopic = log?.topics[2];
      if (!creatorTopic) return null;
      return { creator: getAddress(`0x${creatorTopic.slice(26)}`) };
    });
  }
}
