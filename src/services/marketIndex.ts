import { createPublicClient, getAddress, http, parseAbi, parseEventLogs, type Address, type Hex, type PublicClient } from "viem";
import chainRegistry from "../lib/chains.json";
import type { MarketRow, Store } from "../store/types";
import { badRequest } from "../errors";

const NATIVE = "0x0000000000000000000000000000000000000000";

const vaultAbi = parseAbi([
  "event MarketCreated(bytes32 indexed poolId, address token0, address token1, bytes32 indexed creator, uint256 amount0, uint256 amount1, uint256 shares)",
  "function pools(bytes32 id) view returns (uint128 reserve0, uint128 reserve1, uint128 totalShares, uint128 owed0, uint128 owed1, bytes32 creator)",
]);
const erc20Abi = parseAbi(["function name() view returns (string)", "function symbol() view returns (string)", "function decimals() view returns (uint8)"]);

export interface IndexedChain {
  chainId: number;
  name: string;
  nativeSymbol: string;
  nativeName: string;
  rpcUrl: string;
}

interface RegistryEntry { id: string; name: string; chainId: number; native: { symbol: string; name: string }; rpc: string }

/** Chains the index can cover: the ones the order feed accepts, with their public RPC. Override one with RPC_URL_<chainId>. */
export function indexedChains(orderChainIds: number[], env: Record<string, string | undefined>, robinhoodRpc: string): IndexedChain[] {
  return (chainRegistry as RegistryEntry[])
    .filter((c) => orderChainIds.includes(c.chainId))
    .map((c) => ({
      chainId: c.chainId, name: c.name, nativeSymbol: c.native.symbol, nativeName: c.native.name,
      rpcUrl: env[`RPC_URL_${c.chainId}`] || (c.chainId === 4663 ? robinhoodRpc : c.rpc),
    }));
}

export interface CreatedLog { poolId: Hex; token0: Address; token1: Address; creator: Hex; block: number; txHash: Hex }
export interface PoolState { reserve0: bigint; reserve1: bigint; totalShares: bigint }
export interface TokenFacts { symbol: string; name: string; decimals: number }

/** The few chain reads the index needs. Tests replace it. */
export interface MarketReader {
  latestBlock(): Promise<number>;
  hasCode(vault: Address): Promise<boolean>;
  createdLogs(vault: Address, from: number, to: number): Promise<CreatedLog[]>;
  createdInTx(vault: Address, txHash: Hex): Promise<CreatedLog[]>;
  pool(vault: Address, poolId: Hex): Promise<PoolState | null>;
  token(token: Address): Promise<TokenFacts>;
}

export class ViemMarketReader implements MarketReader {
  private readonly pub: PublicClient;
  constructor(private readonly chain: IndexedChain) {
    this.pub = createPublicClient({ transport: http(chain.rpcUrl, { timeout: 15_000 }) }) as PublicClient;
  }
  async latestBlock() { return Number(await this.pub.getBlockNumber()); }
  async hasCode(vault: Address) { const c = await this.pub.getCode({ address: vault }); return !!c && c !== "0x"; }
  async createdLogs(vault: Address, from: number, to: number): Promise<CreatedLog[]> {
    const logs = await this.pub.getContractEvents({ address: vault, abi: vaultAbi, eventName: "MarketCreated", fromBlock: BigInt(from), toBlock: BigInt(to) });
    return logs.flatMap((l) => (l.args.poolId && l.args.token0 && l.args.token1 && l.args.creator
      ? [{ poolId: l.args.poolId, token0: getAddress(l.args.token0), token1: getAddress(l.args.token1), creator: l.args.creator, block: Number(l.blockNumber), txHash: l.transactionHash }]
      : []));
  }
  async createdInTx(vault: Address, txHash: Hex): Promise<CreatedLog[]> {
    const receipt = await this.pub.getTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") return [];
    const logs = parseEventLogs({ abi: vaultAbi, eventName: "MarketCreated", logs: receipt.logs.filter((l) => l.address.toLowerCase() === vault.toLowerCase()) });
    return logs.map((l) => ({ poolId: l.args.poolId, token0: getAddress(l.args.token0), token1: getAddress(l.args.token1), creator: l.args.creator, block: Number(receipt.blockNumber), txHash }));
  }
  async pool(vault: Address, poolId: Hex): Promise<PoolState | null> {
    const [reserve0, reserve1, totalShares] = await this.pub.readContract({ address: vault, abi: vaultAbi, functionName: "pools", args: [poolId] });
    return totalShares === 0n && reserve0 === 0n && reserve1 === 0n ? null : { reserve0, reserve1, totalShares };
  }
  async token(token: Address): Promise<TokenFacts> {
    if (token.toLowerCase() === NATIVE) return { symbol: this.chain.nativeSymbol, name: this.chain.nativeName, decimals: 18 };
    const short = `${token.slice(0, 6)}…${token.slice(-4)}`;
    const [symbol, name, decimals] = await Promise.all([
      this.pub.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }).catch(() => short),
      this.pub.readContract({ address: token, abi: erc20Abi, functionName: "name" }).catch(() => short),
      this.pub.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
    ]);
    return { symbol: String(symbol).slice(0, 32), name: String(name).slice(0, 64), decimals: Number(decimals) };
  }
}

const POLL_MS = 60_000;
const CHUNK = 4_000;
const FIRST_LOOKBACK = 200_000;

export interface MarketIndexOptions {
  store: Store;
  vault: Address;
  chains: IndexedChain[];
  reader?: (chain: IndexedChain) => MarketReader;
  now: () => number;
  /** First block to read per chain, when known. Otherwise the last FIRST_LOOKBACK blocks. */
  fromBlock?: (chainId: number) => number | undefined;
  log?: (m: string) => void;
}

/**
 * Keeps every market of the shared vault in the database, so the app lists them without reading logs from an RPC on each visit.
 * It reads new MarketCreated logs from where it stopped and also takes a market the moment the app reports its transaction.
 */
export class MarketIndex {
  private readers = new Map<number, MarketReader>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly tokenCache = new Map<string, TokenFacts>();

  constructor(private readonly o: MarketIndexOptions) {}

  private reader(c: IndexedChain): MarketReader {
    let r = this.readers.get(c.chainId);
    if (!r) { r = (this.o.reader ?? ((x) => new ViemMarketReader(x)))(c); this.readers.set(c.chainId, r); }
    return r;
  }
  private chain(chainId: number): IndexedChain | undefined { return this.o.chains.find((c) => c.chainId === chainId); }

  start(): void {
    if (this.timer) return;
    void this.cycle();
    this.timer = setInterval(() => void this.cycle(), POLL_MS);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** One pass over every chain. A chain that fails is logged and tried again next time; the others carry on. */
  async cycle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const c of this.o.chains) {
        try { await this.indexChain(c); } catch (e) { this.o.log?.(`market index ${c.name}: ${(e as Error).message.split("\n")[0]}`); }
      }
    } finally { this.running = false; }
  }

  private async facts(r: MarketReader, chainId: number, token: Address): Promise<TokenFacts> {
    const k = `${chainId}:${token.toLowerCase()}`;
    const hit = this.tokenCache.get(k);
    if (hit) return hit;
    const f = await r.token(token);
    this.tokenCache.set(k, f);
    return f;
  }

  private async save(c: IndexedChain, r: MarketReader, l: CreatedLog): Promise<boolean> {
    const state = await r.pool(this.o.vault, l.poolId);
    if (!state) return false;
    const [t0, t1] = await Promise.all([this.facts(r, c.chainId, l.token0), this.facts(r, c.chainId, l.token1)]);
    const now = Math.floor(this.o.now() / 1000);
    const old = (await this.o.store.listMarkets(c.chainId)).find((m) => m.poolId === l.poolId.toLowerCase());
    await this.o.store.upsertMarket({
      chainId: c.chainId, poolId: l.poolId.toLowerCase(), vault: this.o.vault,
      token0: l.token0, token1: l.token1,
      symbol0: t0.symbol, name0: t0.name, decimals0: t0.decimals, symbol1: t1.symbol, name1: t1.name, decimals1: t1.decimals,
      creator: l.creator, createdBlock: old?.createdBlock ?? l.block, createdTx: old?.createdTx ?? l.txHash,
      reserve0: state.reserve0.toString(), reserve1: state.reserve1.toString(), totalShares: state.totalShares.toString(),
      createdAt: old?.createdAt ?? now, updatedAt: now,
    });
    return true;
  }

  /** Reads one range of logs, halving it when the node refuses it. */
  private async logs(r: MarketReader, from: number, to: number): Promise<CreatedLog[]> {
    try { return await r.createdLogs(this.o.vault, from, to); } catch (e) {
      if (to - from < 500) throw e;
      const mid = from + Math.floor((to - from) / 2);
      return [...(await this.logs(r, from, mid)), ...(await this.logs(r, mid + 1, to))];
    }
  }

  async indexChain(c: IndexedChain): Promise<void> {
    const r = this.reader(c);
    if (!(await r.hasCode(this.o.vault))) return;
    const latest = await r.latestBlock();
    const key = `markets:${c.chainId}`;
    const saved = await this.o.store.getIndexCursor(key);
    let next = saved !== null ? saved + 1 : Math.max(0, this.o.fromBlock?.(c.chainId) ?? latest - FIRST_LOOKBACK);
    while (next <= latest) {
      const to = Math.min(latest, next + CHUNK - 1);
      for (const l of await this.logs(r, next, to)) await this.save(c, r, l);
      await this.o.store.setIndexCursor(key, to);
      next = to + 1;
    }
  }

  /**
   * Re-reads the reserves of every stored market, one read per pool, so the totals shown on the landing page follow liquidity that
   * was added or traded after the market was created. A chain or pool that fails keeps its old numbers until the next pass.
   */
  async refreshReserves(): Promise<void> {
    for (const c of this.o.chains) {
      try {
        const markets = await this.o.store.listMarkets(c.chainId);
        if (markets.length === 0) continue;
        const r = this.reader(c);
        const now = Math.floor(this.o.now() / 1000);
        for (const m of markets) {
          try {
            const s = await r.pool(this.o.vault, m.poolId as Hex);
            const next = s ?? { reserve0: 0n, reserve1: 0n, totalShares: 0n };
            if (next.reserve0.toString() === m.reserve0 && next.reserve1.toString() === m.reserve1 && next.totalShares.toString() === m.totalShares) continue;
            await this.o.store.upsertMarket({ ...m, reserve0: next.reserve0.toString(), reserve1: next.reserve1.toString(), totalShares: next.totalShares.toString(), updatedAt: now });
          } catch (e) { this.o.log?.(`reserves ${c.name}: ${(e as Error).message.split("\n")[0]}`); }
        }
      } catch (e) { this.o.log?.(`reserves ${c.name}: ${(e as Error).message.split("\n")[0]}`); }
    }
  }

  /** The app tells us a market creation transaction. Only what the chain's receipt shows is stored. */
  async report(chainId: number, txHash: string): Promise<number> {
    const c = this.chain(chainId);
    if (!c) throw badRequest("That chain is not indexed.");
    if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw badRequest("txHash is not a transaction hash.");
    const r = this.reader(c);
    let logs = await r.createdInTx(this.o.vault, txHash as Hex).catch(() => [] as CreatedLog[]);
    if (logs.length === 0) { await new Promise((res) => setTimeout(res, 2_000)); logs = await r.createdInTx(this.o.vault, txHash as Hex).catch(() => [] as CreatedLog[]); }
    let saved = 0;
    for (const l of logs) if (await this.save(c, r, l)) saved += 1;
    return saved;
  }

  async list(chainId?: number): Promise<MarketRow[]> { return this.o.store.listMarkets(chainId); }
}
