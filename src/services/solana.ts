import { z } from "zod";
import type { Deps } from "../deps";
import { ApiError, badRequest, unavailable } from "../errors";

const base58 = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "must be a base58 Solana address");

export const solanaQuoteRequest = z
  .object({
    inputMint: base58,
    outputMint: base58,
    amount: z.string().regex(/^[1-9][0-9]{0,19}$/, "must be a positive integer string"),
    slippageBps: z.number().int().min(1).max(5000),
    venue: z.enum(["raydium", "meteora", "orca"]).default("raydium"),
  })
  .strict()
  .refine((value) => value.inputMint !== value.outputMint, { message: "inputMint and outputMint must differ" });

export type SolanaQuoteRequest = z.infer<typeof solanaQuoteRequest>;

export interface SolanaQuote {
  venue: "raydium" | "meteora" | "orca";
  inputMint: string;
  outputMint: string;
  inputAmount: string;
  outputAmount: string;
  minimumOutputAmount: string;
  priceImpactPct: number | null;
  slippageBps: number;
}

const raydiumResponse = z
  .object({
    success: z.boolean(),
    data: z
      .object({
        inputMint: z.string(),
        outputMint: z.string(),
        inputAmount: z.union([z.string(), z.number()]).transform(String),
        outputAmount: z.union([z.string(), z.number()]).transform(String),
        otherAmountThreshold: z.union([z.string(), z.number()]).transform(String),
        priceImpactPct: z.number().optional(),
      })
      .passthrough(),
  })
  .passthrough();

/** Solana RPC URL: Helius is the only keyed provider this service uses. */
export function solanaRpcUrl(deps: Pick<Deps, "config">): string {
  const key = deps.config.HELIUS_API_KEY;
  if (!key) throw unavailable("Solana RPC (Helius) is not configured.");
  return `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(key)}`;
}

export function parseSolanaQuoteRequest(payload: unknown): SolanaQuoteRequest {
  const parsed = solanaQuoteRequest.safeParse(payload);
  if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? "Invalid quote request.");
  return parsed.data;
}

export async function solanaQuote(deps: Deps, request: SolanaQuoteRequest): Promise<SolanaQuote> {
  if (request.venue !== "raydium") {
    // Meteora and Orca quoting needs their on-chain SDKs and a pool lookup; not implemented yet.
    throw unavailable(`Solana routing through ${request.venue} is not available yet.`);
  }
  const query = new URLSearchParams({
    inputMint: request.inputMint,
    outputMint: request.outputMint,
    amount: request.amount,
    slippageBps: String(request.slippageBps),
    txVersion: "V0",
  });
  let response: Response;
  try {
    response = await deps.fetch(`${deps.config.RAYDIUM_API_URL.replace(/\/$/, "")}/compute/swap-base-in?${query}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new ApiError(502, "Raydium is unavailable.");
  }
  if (response.status === 429) throw new ApiError(429, "Raydium request limit exceeded.", { retryAfter: 5 });
  const parsed = raydiumResponse.safeParse(await response.json().catch(() => null));
  if (!parsed.success || !parsed.data.success) throw badRequest("Raydium has no route for this swap.");
  const data = parsed.data.data;
  if (data.inputMint !== request.inputMint || data.outputMint !== request.outputMint) {
    throw new ApiError(502, "Raydium returned a quote for a different pair.");
  }
  return {
    venue: "raydium",
    inputMint: data.inputMint,
    outputMint: data.outputMint,
    inputAmount: data.inputAmount,
    outputAmount: data.outputAmount,
    minimumOutputAmount: data.otherAmountThreshold,
    priceImpactPct: data.priceImpactPct ?? null,
    slippageBps: request.slippageBps,
  };
}
