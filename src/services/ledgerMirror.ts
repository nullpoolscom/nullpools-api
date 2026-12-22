import { Account, RpcProvider } from "starknet";
import type { Config } from "../config";
import { submitOrderCalldata, type LedgerOrderBody } from "../lib/ledgerCodec";
import type { OrderRecord } from "./orders";

export interface LedgerPoster {
  /** Sends one `submit_order` call and resolves with the transaction hash once it is accepted. */
  post(calldata: string[]): Promise<string>;
}

export interface MirrorOptions {
  poster: LedgerPoster | null;
  now: () => number;
  /** Most orders posted per hour, all accounts together. */
  perHour: number;
  /** Most orders posted per hour for one account. */
  perAccountPerHour: number;
  /** Account ids (any case) that skip both hourly limits. The queue size limit still applies. */
  exemptAccounts?: readonly string[];
  maxQueue?: number;
  log?: (message: string) => void;
}

const HOUR_MS = 3_600_000;

/**
 * Copies every order the API accepted onto the public Starknet ledger, posted by the service's own Starknet
 * wallet. The user's wallet never appears. Orders are posted one at a time (one nonce) and the API has already
 * verified the ML-DSA signature, so only valid orders cost anything. Rate limits bound what the wallet can spend.
 */
export class LedgerMirror {
  private readonly queue: OrderRecord[] = [];
  private readonly seen = new Set<string>();
  private readonly postedAt: number[] = [];
  private readonly byAccount = new Map<string, number[]>();
  private readonly exempt: ReadonlySet<string>;
  private running: Promise<void> | null = null;

  constructor(private readonly opts: MirrorOptions) {
    this.exempt = new Set((opts.exemptAccounts ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean));
  }

  get enabled(): boolean {
    return this.opts.poster !== null;
  }

  /** Returns true when the order was queued for posting. Never throws and never blocks the caller. */
  enqueue(record: OrderRecord): boolean {
    if (!this.opts.poster) return false;
    if (this.seen.has(record.id)) return false;
    if (this.queue.length >= (this.opts.maxQueue ?? 200)) return false;
    if (this.exempt.has(record.account.toLowerCase())) {
      this.seen.add(record.id);
      this.queue.push(record);
      this.running ??= this.drain().finally(() => { this.running = null; });
      return true;
    }
    const now = this.opts.now();
    const recent = this.prune(this.postedAt, now);
    const mine = this.prune(this.byAccount.get(record.account) ?? [], now);
    if (recent >= this.opts.perHour) return false;
    if (mine >= this.opts.perAccountPerHour) return false;
    // Reserve the slot now, so orders still waiting to be posted count against the limits.
    this.postedAt.push(now);
    this.byAccount.set(record.account, [...(this.byAccount.get(record.account) ?? []), now]);
    this.seen.add(record.id);
    this.queue.push(record);
    this.running ??= this.drain().finally(() => { this.running = null; });
    return true;
  }

  /** Resolves when the queue is empty (used by tests). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private prune(list: number[], now: number): number {
    while (list.length && list[0]! <= now - HOUR_MS) list.shift();
    return list.length;
  }

  private async drain(): Promise<void> {
    while (this.queue.length) {
      const record = this.queue.shift()!;
      try {
        const body: LedgerOrderBody = {
          kind: record.kind, chainId: record.chainId, vault: record.vault, publicKey: record.publicKey,
          signature: record.signature, order: record.order, route: record.route,
        };
        const calldata = submitOrderCalldata(body);
        let hash: string;
        try {
          hash = await this.opts.poster!.post(calldata);
        } catch {
          hash = await this.opts.poster!.post(calldata); // one retry
        }
        this.opts.log?.(`ledger mirror: ${record.kind} ${record.id.slice(0, 10)} posted in ${hash}`);
      } catch (e) {
        this.opts.log?.(`ledger mirror: skipped ${record.id.slice(0, 10)}: ${e instanceof Error ? e.message : "error"}`);
      }
    }
  }
}

/** The service's own Starknet wallet, which pays for every post. */
export function starknetPoster(config: Config): LedgerPoster | null {
  const { LEDGER_ADDRESS, STARKNET_SERVICE_ACCOUNT_ADDRESS, STARKNET_SERVICE_ACCOUNT_PRIVATE_KEY, STARKNET_RPC_URL } = config;
  if (!LEDGER_ADDRESS || !STARKNET_SERVICE_ACCOUNT_ADDRESS || !STARKNET_SERVICE_ACCOUNT_PRIVATE_KEY) return null;
  const provider = new RpcProvider({ nodeUrl: STARKNET_RPC_URL });
  const account = new Account({ provider, address: STARKNET_SERVICE_ACCOUNT_ADDRESS, signer: STARKNET_SERVICE_ACCOUNT_PRIVATE_KEY });
  return {
    async post(calldata) {
      const { transaction_hash } = await account.execute({ contractAddress: LEDGER_ADDRESS, entrypoint: "submit_order", calldata });
      await provider.waitForTransaction(transaction_hash);
      return transaction_hash;
    },
  };
}
