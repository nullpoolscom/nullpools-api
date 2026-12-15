import { z } from "zod";
import type { Deps } from "../deps";
import { ApiError, badRequest } from "../errors";
import { BYTES32_PATTERN } from "../lib/hex";

const statusLike = z.object({ name: z.string().optional(), message: z.string().optional() }).passthrough();
const hop = z
  .object({
    status: z.string().optional(),
    tx: z.object({ txHash: z.string().nullish() }).passthrough().nullish(),
  })
  .passthrough();

const scanMessage = z
  .object({
    guid: z.string(),
    status: statusLike.optional(),
    pathway: z.object({ srcEid: z.coerce.number().int().min(0), dstEid: z.coerce.number().int().min(0) }).passthrough(),
    source: hop.optional(),
    destination: hop.optional(),
    verification: z
      .object({
        dvn: z.object({ status: z.string().optional() }).passthrough().optional(),
        sealer: z.object({ status: z.string().optional() }).passthrough().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const scanResponse = z.object({ data: z.array(scanMessage) }).passthrough();

export interface LayerZeroMessage {
  guid: string;
  statusName: string;
  statusMessage: string;
  sourceStatus: string;
  verificationStatus: string;
  commitStatus: string;
  destinationStatus: string;
  sourceEndpointId: number;
  destinationEndpointId: number;
  sourceTransactionHash: string | null;
  destinationTransactionHash: string | null;
}

const UNKNOWN = "UNKNOWN";
const CACHE_TTL_MS = 5_000;

export class LayerZeroScan {
  private readonly cache = new Map<string, { at: number; value: { messages: LayerZeroMessage[]; checkedAt: string } }>();

  constructor(private readonly deps: Deps) {}

  async messagesForTransaction(txHash: string) {
    if (!BYTES32_PATTERN.test(txHash)) throw badRequest("Invalid transaction hash.");
    const key = txHash.toLowerCase();
    const now = this.deps.now();
    const cached = this.cache.get(key);
    if (cached && now - cached.at < CACHE_TTL_MS) return cached.value;

    const base = this.deps.config.LAYERZERO_SCAN_URL.replace(/\/$/, "");
    let response: Response;
    try {
      response = await this.deps.fetch(`${base}/messages/tx/${key}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new ApiError(502, "LayerZero Scan is unavailable.");
    }
    if (response.status === 404) return this.remember(key, now, []);
    if (response.status === 429) throw new ApiError(429, "LayerZero Scan lookup limit exceeded.", { retryAfter: 10 });
    if (!response.ok) throw new ApiError(502, "LayerZero Scan is unavailable.");

    const parsed = scanResponse.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new ApiError(502, "LayerZero Scan returned an invalid response.");

    const messages = parsed.data.data.flatMap((message): LayerZeroMessage[] => {
      if (!BYTES32_PATTERN.test(message.guid)) return [];
      return [
        {
          guid: message.guid.toLowerCase(),
          statusName: message.status?.name ?? UNKNOWN,
          statusMessage: message.status?.message ?? "",
          sourceStatus: message.source?.status ?? UNKNOWN,
          verificationStatus: message.verification?.dvn?.status ?? UNKNOWN,
          commitStatus: message.verification?.sealer?.status ?? UNKNOWN,
          destinationStatus: message.destination?.status ?? UNKNOWN,
          sourceEndpointId: message.pathway.srcEid,
          destinationEndpointId: message.pathway.dstEid,
          sourceTransactionHash: message.source?.tx?.txHash ?? null,
          destinationTransactionHash: message.destination?.tx?.txHash ?? null,
        },
      ];
    });
    return this.remember(key, now, messages);
  }

  private remember(key: string, now: number, messages: LayerZeroMessage[]) {
    const value = { messages, checkedAt: new Date(now).toISOString() };
    this.cache.set(key, { at: now, value });
    if (this.cache.size > 500) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    return value;
  }
}
