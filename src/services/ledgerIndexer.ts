import { cancelDigest } from "../lib/mldsa/orders";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { hexToBytes } from "viem";
import { EVENT_SELECTORS, parseOrderCancelled, parseOrderSubmitted, type LedgerCancel, type RawEvent } from "../lib/ledgerEvents";
import type { Store } from "../store/types";
import type { OrderBook, OrderRecord } from "./orders";

interface ChainEvent extends RawEvent { block_number?: number }

/** One JSON-RPC call to a Starknet node, with positional params. Tests replace it. */
export type StarknetRpc = <T>(method: string, params: unknown[]) => Promise<T>;

export function starknetRpcOver(fetchFn: typeof fetch, url: string): StarknetRpc {
  return async <T>(method: string, params: unknown[]) => {
    const res = await fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (!res.ok) throw new Error(`Starknet RPC returned ${res.status}`);
    const body = (await res.json()) as { result?: T; error?: { message?: string } };
    if (body.error || body.result === undefined) throw new Error(`Starknet RPC error: ${body.error?.message ?? "empty result"}`);
    return body.result;
  };
}

const cancelValid = (c: LedgerCancel) => (o: OrderRecord): boolean => {
  try {
    return ml_dsa44.verify(hexToBytes(c.signature), hexToBytes(cancelDigest(BigInt(o.chainId), o.vault, o.account, c.nonce)), hexToBytes(o.publicKey));
  } catch {
    return false;
  }
};

/**
 * Reads the Starknet ledger once, on the server, and keeps what it finds in the order book (and so in the database).
 * Browsers and relayers then read the API instead of each calling a Starknet node. The ledger stays the source of truth:
 * anyone can still read it directly, and a fresh database rebuilds itself from it.
 */
export class LedgerIndexer {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(private readonly o: {
    rpc: StarknetRpc;
    ledger: string;
    book: OrderBook;
    store: Pick<Store, "getIndexCursor" | "setIndexCursor">;
    lookbackBlocks: number;
    log?: (m: string) => void;
  }) {}

  private get cursorKey(): string { return `ledger:${this.o.ledger.toLowerCase()}`; }

  private async events(selector: string, from: number): Promise<ChainEvent[]> {
    const out: ChainEvent[] = [];
    let token: string | undefined;
    do {
      const r = await this.o.rpc<{ events: ChainEvent[]; continuation_token?: string }>("starknet_getEvents", [
        { from_block: { block_number: from }, to_block: "latest", address: this.o.ledger, keys: [[selector]], chunk_size: 100, ...(token ? { continuation_token: token } : {}) },
      ]);
      out.push(...r.events);
      token = r.continuation_token;
    } while (token && out.length < 5000);
    return out;
  }

  /** One pass: everything new since the stored block. Returns how many orders were added. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      let from = await this.o.store.getIndexCursor(this.cursorKey);
      if (from === null) from = Math.max(0, (await this.o.rpc<number>("starknet_blockNumber", [])) - this.o.lookbackBlocks);
      const [submitted, cancels] = await Promise.all([this.events(EVENT_SELECTORS.OrderSubmitted, from), this.events(EVENT_SELECTORS.OrderCancelled, from)]);
      let top = from;
      let added = 0;
      for (const e of submitted) {
        top = Math.max(top, e.block_number ?? 0);
        try { if (this.o.book.ingest(parseOrderSubmitted(e))) added += 1; } catch { /* malformed event: ignore */ }
      }
      for (const e of cancels) {
        top = Math.max(top, e.block_number ?? 0);
        try { const c = parseOrderCancelled(e); this.o.book.cancel(c, cancelValid(c)); } catch { /* malformed event: ignore */ }
      }
      // Re-read the last block next time: events of a block that was still being filled are not lost, and ids make repeats harmless.
      await this.o.store.setIndexCursor(this.cursorKey, top);
      if (added) this.o.log?.(`ledger index: ${added} new order(s) read from Starknet`);
      return added;
    } finally {
      this.running = false;
    }
  }

  start(everyMs = 15_000): void {
    if (this.timer) return;
    const run = () => void this.tick().catch((e) => this.o.log?.(`ledger index failed: ${e instanceof Error ? e.message : e}`));
    run();
    this.timer = setInterval(run, everyMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
