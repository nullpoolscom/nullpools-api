import { z } from "zod";
import { ROBINHOOD_CHAIN_ID, STARKNET_MAINNET_CHAIN_ID } from "../config";
import type { Deps } from "../deps";
import { ApiError, badRequest, unavailable } from "../errors";

const requestId = z.union([z.number().int(), z.string()]);

export const ROBINHOOD_RPC_METHODS = [
  "eth_call",
  "eth_chainId",
  "eth_blockNumber",
  "eth_getBalance",
  "eth_getCode",
  "eth_getLogs",
  "eth_getTransactionReceipt",
  "eth_getBlockByNumber",
  // Fees and gas, which the app needs to prepare a transaction.
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_feeHistory",
  "eth_estimateGas",
  "eth_getTransactionCount",
  "eth_getTransactionByHash",
  // Broadcasts a transaction that was already signed in the browser (the one-time wallet of a private route).
  // The proxy never holds a key, and anyone can broadcast a signed transaction on a public RPC anyway.
  "eth_sendRawTransaction",
] as const;

export const STARKNET_RPC_METHODS = [
  "starknet_chainId",
  "starknet_blockNumber",
  "starknet_getBlockWithTxHashes",
  "starknet_getBlockWithTxs",
  "starknet_getBlockWithReceipts",
  "starknet_getNonce",
  "starknet_call",
  "starknet_getClass",
  "starknet_getClassHashAt",
  "starknet_getEvents",
  "starknet_getTransactionReceipt",
  "starknet_getTransactionByHash",
  "starknet_getStorageAt",
  "starknet_estimateFee",
  "starknet_simulateTransactions",
] as const;

const robinhoodRequest = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: requestId,
    method: z.enum(ROBINHOOD_RPC_METHODS),
    // Browser clients leave `params` out for methods without arguments (eth_gasPrice, eth_blockNumber). eth_feeHistory takes three.
    params: z.array(z.unknown()).max(3).default([]),
  })
  .strict();

const starknetRequest = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: requestId,
    method: z.enum(STARKNET_RPC_METHODS),
    params: z.array(z.unknown()).max(4).default([]),
  })
  .strict();

type ChainCheck = { verifiedAt: number } | null;
const CHAIN_CHECK_TTL_MS = 5 * 60_000;

async function postJson(deps: Deps, url: string, body: unknown): Promise<{ status: number; json: unknown }> {
  let response: Response;
  try {
    response = await deps.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { status: 0, json: null };
  }
  const json = await response.json().catch(() => null);
  return { status: response.status, json };
}

function isRpcEnvelope(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && (value as { jsonrpc?: unknown }).jsonrpc === "2.0";
}

export class RpcProxy {
  private robinhoodChecked: ChainCheck = null;
  private starknetChecked: ChainCheck = null;

  constructor(private readonly deps: Deps) {}

  async robinhood(payload: unknown): Promise<unknown> {
    const parsed = robinhoodRequest.safeParse(payload);
    if (!parsed.success) throw badRequest("Invalid or unsupported RPC request.");
    await this.ensureRobinhood();
    return await this.forward(this.deps.config.ROBINHOOD_RPC_URL, parsed.data, "Robinhood Chain RPC");
  }

  async starknet(payload: unknown): Promise<unknown> {
    const parsed = starknetRequest.safeParse(payload);
    if (!parsed.success) throw badRequest("Invalid or unsupported RPC request.");
    await this.ensureStarknet();
    return await this.forward(this.deps.config.STARKNET_RPC_URL, parsed.data, "Starknet RPC");
  }

  private async forward(url: string, body: unknown, label: string): Promise<unknown> {
    const { status, json } = await postJson(this.deps, url, body);
    if (status === 429) {
      throw new ApiError(429, "RPC request limit exceeded.", { retryAfter: 5 });
    }
    if (!isRpcEnvelope(json)) throw unavailable(`${label} is unavailable.`);
    return json;
  }

  private async ensureRobinhood() {
    const now = this.deps.now();
    if (this.robinhoodChecked && now - this.robinhoodChecked.verifiedAt < CHAIN_CHECK_TTL_MS) return;
    const { json } = await postJson(this.deps, this.deps.config.ROBINHOOD_RPC_URL, {
      jsonrpc: "2.0",
      id: 1,
      method: "eth_chainId",
      params: [],
    });
    const result = isRpcEnvelope(json) ? json.result : undefined;
    if (typeof result !== "string" || !/^0x[0-9a-f]+$/i.test(result) || Number(BigInt(result)) !== ROBINHOOD_CHAIN_ID) {
      throw unavailable("Robinhood Chain RPC is not serving chain 4663.");
    }
    this.robinhoodChecked = { verifiedAt: now };
  }

  private async ensureStarknet() {
    const now = this.deps.now();
    if (this.starknetChecked && now - this.starknetChecked.verifiedAt < CHAIN_CHECK_TTL_MS) return;
    const { json } = await postJson(this.deps, this.deps.config.STARKNET_RPC_URL, {
      jsonrpc: "2.0",
      id: 1,
      method: "starknet_chainId",
      params: [],
    });
    const result = isRpcEnvelope(json) ? json.result : undefined;
    if (typeof result !== "string" || !/^0x[0-9a-f]+$/i.test(result) || BigInt(result) !== BigInt(STARKNET_MAINNET_CHAIN_ID)) {
      throw unavailable("Starknet Mainnet RPC is not serving SN_MAIN.");
    }
    this.starknetChecked = { verifiedAt: now };
  }
}
