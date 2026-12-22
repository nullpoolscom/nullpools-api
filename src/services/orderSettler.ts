import { createPublicClient, http, type Address, type Hex } from "viem";
import type { OrderBook } from "./orders";

const nonceUsedAbi = [{ type: "function", name: "nonceUsed", stateMutability: "view", inputs: [{ name: "account", type: "bytes32" }, { name: "nonce", type: "uint256" }], outputs: [{ type: "bool" }] }] as const;

/** Asks a chain whether the vault has used an order's nonce. Tests replace it. */
export type NonceReader = (chainId: number, vault: Address, account: Hex, nonce: bigint) => Promise<boolean>;

export function nonceReaderFor(rpcByChain: Record<number, string>): NonceReader {
  const clients = new Map<number, ReturnType<typeof createPublicClient>>();
  return async (chainId, vault, account, nonce) => {
    const url = rpcByChain[chainId];
    if (!url) throw new Error(`no RPC for chain ${chainId}`);
    let client = clients.get(chainId);
    if (!client) { client = createPublicClient({ transport: http(url, { timeout: 10_000 }) }); clients.set(chainId, client); }
    return (await client.readContract({ address: vault, abi: nonceUsedAbi, functionName: "nonceUsed", args: [account, nonce] })) as boolean;
  };
}

/**
 * Marks an open order as executed once its vault has used the nonce, so it leaves the Feed and stays in history.
 * Read-only calls, one per open order and pass; orders past their deadline are skipped.
 */
export class OrderSettler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(private readonly o: { book: OrderBook; read: NonceReader; now: () => number; log?: (m: string) => void }) {}

  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      let done = 0;
      const nowS = Math.floor(this.o.now() / 1000);
      for (const order of this.o.book.open()) {
        if (order.deadline <= nowS) continue;
        try {
          if (await this.o.read(order.chainId, order.vault, order.account, BigInt(order.order.nonce!))) {
            this.o.book.markExecuted(order.id);
            done += 1;
          }
        } catch { /* chain unreachable: try again next pass */ }
      }
      if (done) this.o.log?.(`order settler: ${done} order(s) executed on chain`);
      return done;
    } finally {
      this.running = false;
    }
  }

  start(everyMs = 20_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => undefined), everyMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
