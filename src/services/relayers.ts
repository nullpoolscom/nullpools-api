import { isAddress, recoverMessageAddress, type Address } from "viem";
import { z } from "zod";
import { badRequest } from "../errors";

/** A relayer counts as ready while its last signed heartbeat is newer than this. */
export const READY_WINDOW_SECONDS = 60;
const MAX_LISTED = 200;
const MAX_CHAINS = 64;

/** Exact text a relayer signs. The relayer package builds the same string. */
export function heartbeatMessage(address: string, chainIds: readonly number[], timestamp: number): string {
  return `Nullpools relayer heartbeat\naddress: ${address.toLowerCase()}\nchains: ${[...chainIds].join(",")}\ntime: ${timestamp}`;
}

const bodySchema = z.object({
  address: z.string().refine((v) => isAddress(v, { strict: false }), "invalid address"),
  chainIds: z.array(z.number().int().positive()).min(1).max(MAX_CHAINS),
  timestamp: z.number().int().positive(),
  signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
});

export interface ReadyRelayer {
  address: Address;
  chainIds: number[];
  /** Unix seconds of the last accepted heartbeat. */
  lastSeen: number;
}

interface Entry { address: Address; chainIds: number[]; lastSeenMs: number }

/**
 * Who is running a relayer right now. A relayer proves it holds its key by signing a timestamped heartbeat;
 * the list lives in memory and refills within a minute after a restart. A heartbeat says the process is up
 * and holds that key. It does not prove the wallet has gas, so treat "ready" as "online".
 */
export class RelayerRegistry {
  private readonly entries = new Map<string, Entry>();
  constructor(private readonly opts: { now: () => number }) {}

  async heartbeat(raw: unknown): Promise<{ ok: true }> {
    const parsed = bodySchema.safeParse(raw);
    if (!parsed.success) throw badRequest("The heartbeat is malformed.");
    const { address, timestamp, signature } = parsed.data;
    const chainIds = [...new Set(parsed.data.chainIds)].sort((a, b) => a - b);
    const nowSec = Math.floor(this.opts.now() / 1000);
    if (Math.abs(nowSec - timestamp) > READY_WINDOW_SECONDS) throw badRequest("The heartbeat timestamp is too far from server time.");
    let signer: string;
    try {
      signer = await recoverMessageAddress({ message: heartbeatMessage(address, chainIds, timestamp), signature: signature as `0x${string}` });
    } catch {
      throw badRequest("The heartbeat signature is invalid.");
    }
    if (signer.toLowerCase() !== address.toLowerCase()) throw badRequest("The heartbeat signature does not match the address.");

    this.prune();
    const key = address.toLowerCase();
    if (!this.entries.has(key) && this.entries.size >= MAX_LISTED) {
      const oldest = [...this.entries.entries()].sort((a, b) => a[1].lastSeenMs - b[1].lastSeenMs)[0];
      if (oldest) this.entries.delete(oldest[0]);
    }
    this.entries.set(key, { address: signer as Address, chainIds, lastSeenMs: this.opts.now() });
    return { ok: true };
  }

  /** Ready relayers, newest first. With a chain id, only those serving that chain. */
  ready(chainId?: number): ReadyRelayer[] {
    this.prune();
    return [...this.entries.values()]
      .filter((e) => chainId === undefined || e.chainIds.includes(chainId))
      .sort((a, b) => b.lastSeenMs - a.lastSeenMs)
      .map((e) => ({
        address: e.address,
        chainIds: e.chainIds,
        lastSeen: Math.floor(e.lastSeenMs / 1000),
      }));
  }

  private prune(): void {
    const cutoff = this.opts.now() - READY_WINDOW_SECONDS * 1000;
    for (const [k, e] of this.entries) if (e.lastSeenMs < cutoff) this.entries.delete(k);
  }
}
