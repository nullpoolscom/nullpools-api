import { loadConfig, type Config } from "../src/config";
import { createApp } from "../src/app";
import type { Deps } from "../src/deps";
import { RateLimiter } from "../src/http/security";
import { MemoryStore } from "../src/store/memory";
import type { EvmChain, MarketInfo, VaultAsset } from "../src/chain/evm";
import type { SettlementState, StarknetChain, StarknetReceipt } from "../src/chain/starknet";

export const ORIGIN = "https://app.nullpools.test";

export class FakeEvm implements EvmChain {
  rpcConfigured = true;
  routerConfigured = true;
  registryConfigured = true;
  recipients = new Map<string, bigint>();
  markets = new Map<string, MarketInfo>();
  vault = new Map<string, VaultAsset>();
  creations = new Map<string, string>();
  async getStarknetRecipient(wallet: string) {
    return this.recipients.get(wallet.toLowerCase()) ?? 0n;
  }
  async getMarket(poolId: string) {
    return this.markets.get(poolId.toLowerCase()) ?? null;
  }
  async getVaultAsset(assetId: string) {
    return this.vault.get(assetId.toLowerCase()) ?? null;
  }
  async getTokenMetadata(token: string) {
    return { name: `Token ${token.slice(2, 6)}`, symbol: "TKN", decimals: 6 };
  }
  async verifyPoolCreation(transactionHash: string, poolId: string) {
    const creator = this.creations.get(`${transactionHash}:${poolId}`);
    return creator ? { creator } : null;
  }
}

export class FakeStarknet implements StarknetChain {
  rpcConfigured = true;
  oappConfigured = true;
  serviceAccountConfigured = true;
  accountClassConfigured = true;
  deployed = new Set<string>();
  deploys: string[] = [];
  settlements = new Map<bigint, SettlementState>();
  assets = new Map<bigint, { sourceToken: bigint; representation: bigint; decimals: number }>();
  receipts = new Map<string, StarknetReceipt>();
  senders = new Map<string, bigint>();
  privacyPool = 0x999n;
  confirmed: Array<[bigint, bigint]> = [];
  registered: bigint[] = [];
  async getChainId() {
    return "0x534e5f4d41494e";
  }
  async getSettlement(operationId: bigint) {
    return this.settlements.get(operationId) ?? { status: 0, assetId: 0n, representation: 0n, recipient: 0n, amount: 0n };
  }
  async getPrivateCreditTransaction() {
    return 0n;
  }
  async getAsset(assetId: bigint) {
    return this.assets.get(assetId) ?? { sourceToken: 0n, representation: 0n, decimals: 0 };
  }
  async getPrivacyPool() {
    return this.privacyPool;
  }
  async getClassHashAt(address: string) {
    return this.deployed.has(address) ? 0x1234n : null;
  }
  async getTransactionReceipt(hash: string) {
    return this.receipts.get(hash) ?? null;
  }
  async getTransactionSender(hash: string) {
    return this.senders.get(hash) ?? null;
  }
  async deployAccount(args: { classHash: string; publicKey: string }) {
    this.deploys.push(args.publicKey);
    return "0xdeadbeef";
  }
  async confirmPrivateCredit(operationId: bigint, credit: bigint) {
    this.confirmed.push([operationId, credit]);
    return "0xc0ffee";
  }
  async registerAsset(args: { assetId: bigint }) {
    this.registered.push(args.assetId);
    return "0xabc123";
  }
}

export interface Harness {
  deps: Deps;
  app: ReturnType<typeof createApp>;
  evm: FakeEvm;
  starknet: FakeStarknet;
  store: MemoryStore;
  clock: { ms: number };
  calls: Array<{ url: string; init?: RequestInit }>;
  respond: (handler: (url: string, init?: RequestInit) => Response | Promise<Response>) => void;
}

export function harness(env: Record<string, string> = {}): Harness {
  const config: Config = loadConfig({
    NODE_ENV: "test",
    ALLOWED_ORIGINS: ORIGIN,
    KEY_ENCRYPTION_KEY: "11".repeat(32),
    STARKNET_ACCOUNT_CLASS_HASH: "0x1234",
    STARKNET_OAPP_ADDRESS: "0x77",
    CREDIT_PROCESSING_ENABLED: "true",
    ...env,
  });
  const evm = new FakeEvm();
  const starknet = new FakeStarknet();
  const store = new MemoryStore();
  const clock = { ms: 1_800_000_000_000 };
  const calls: Harness["calls"] = [];
  let handler: (url: string, init?: RequestInit) => Response | Promise<Response> = () => new Response("not mocked", { status: 500 });
  const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, ...(init ? { init } : {}) });
    return await handler(url, init);
  }) as typeof fetch;
  const deps: Deps = { config, store, evm, starknet, limiter: new RateLimiter(() => clock.ms), fetch: fetchMock, now: () => clock.ms };
  return { deps, app: createApp(deps), evm, starknet, store, clock, calls, respond: (h) => (handler = h) };
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export function post(h: Harness, path: string, body: unknown, headers: Record<string, string> = {}) {
  return h.app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });
}
