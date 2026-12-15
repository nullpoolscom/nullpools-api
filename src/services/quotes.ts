import { z } from "zod";
import { ROBINHOOD_CHAIN_ID } from "../config";
import type { Deps } from "../deps";
import { ApiError, badRequest, unavailable } from "../errors";
import { ADDRESS_PATTERN } from "../lib/hex";

export const NATIVE_TOKEN = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

const address = z.string().regex(ADDRESS_PATTERN, "must be a 20-byte hex address");

export const quoteRequest = z
  .object({
    sellToken: address,
    buyToken: address,
    sellAmount: z.string().regex(/^[1-9][0-9]{0,77}$/, "must be a positive integer string"),
    taker: address,
    slippageBps: z.number().int().min(1).max(5000),
  })
  .strict()
  .refine((value) => value.sellToken.toLowerCase() !== value.buyToken.toLowerCase(), {
    message: "sellToken and buyToken must differ",
  });

export type QuoteRequest = z.infer<typeof quoteRequest>;

export interface Quote {
  chainId: number;
  sellToken: string;
  buyToken: string;
  sellAmount: string;
  buyAmount: string;
  allowanceTarget: string | null;
  transaction: { to: string; data: string; value: string; gas: string | null };
}

const uint = z.union([z.string(), z.number()]).transform((value) => String(value)).pipe(z.string().regex(/^[0-9]+$/));
const hexData = z.string().regex(/^0x([0-9a-fA-F]{2})*$/);

async function getJson(deps: Deps, url: string, init: RequestInit, label: string): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await deps.fetch(url, { ...init, signal: AbortSignal.timeout(12_000) });
  } catch {
    throw new ApiError(502, `${label} is unavailable.`);
  }
  const body = await response.json().catch(() => null);
  if (response.status === 429) throw new ApiError(429, `${label} request limit exceeded.`, { retryAfter: 5 });
  return { status: response.status, body };
}

export function parseQuoteRequest(payload: unknown): QuoteRequest {
  const parsed = quoteRequest.safeParse(payload);
  if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? "Invalid quote request.");
  return parsed.data;
}

const kyberRoutes = z
  .object({
    code: z.number().optional(),
    data: z
      .object({
        routeSummary: z.record(z.unknown()),
        routerAddress: address,
      })
      .passthrough(),
  })
  .passthrough();

const kyberBuild = z
  .object({
    data: z
      .object({
        amountOut: uint,
        data: hexData,
        routerAddress: address,
        gas: uint.optional(),
        transactionValue: uint.optional(),
      })
      .passthrough(),
  })
  .passthrough();

export async function kyberQuote(deps: Deps, request: QuoteRequest): Promise<Quote> {
  const slug = deps.config.KYBER_CHAIN_SLUG;
  if (!slug) throw unavailable("KyberSwap routing is not configured for Robinhood Chain.");
  const base = `${deps.config.KYBER_API_URL.replace(/\/$/, "")}/${encodeURIComponent(slug)}/api/v1`;
  const headers = { accept: "application/json", "x-client-id": deps.config.KYBER_CLIENT_ID };

  const query = new URLSearchParams({
    tokenIn: request.sellToken,
    tokenOut: request.buyToken,
    amountIn: request.sellAmount,
  });
  const routes = await getJson(deps, `${base}/routes?${query}`, { headers }, "KyberSwap");
  const parsedRoutes = kyberRoutes.safeParse(routes.body);
  if (!parsedRoutes.success) {
    if (routes.status >= 400 && routes.status < 500) throw badRequest("KyberSwap has no route for this swap.");
    throw new ApiError(502, "KyberSwap returned an invalid response.");
  }

  const deadline = Math.floor(deps.now() / 1000) + 20 * 60;
  const build = await getJson(
    deps,
    `${base}/route/build`,
    {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        routeSummary: parsedRoutes.data.data.routeSummary,
        sender: request.taker,
        recipient: request.taker,
        slippageTolerance: request.slippageBps,
        deadline,
        source: deps.config.KYBER_CLIENT_ID,
      }),
    },
    "KyberSwap",
  );
  const parsedBuild = kyberBuild.safeParse(build.body);
  if (!parsedBuild.success) throw new ApiError(502, "KyberSwap returned an invalid response.");
  const data = parsedBuild.data.data;
  const native = request.sellToken.toLowerCase() === NATIVE_TOKEN;
  return {
    chainId: ROBINHOOD_CHAIN_ID,
    sellToken: request.sellToken,
    buyToken: request.buyToken,
    sellAmount: request.sellAmount,
    buyAmount: data.amountOut,
    allowanceTarget: native ? null : data.routerAddress,
    transaction: {
      to: data.routerAddress,
      data: data.data,
      value: native ? (data.transactionValue ?? request.sellAmount) : "0",
      gas: data.gas ?? null,
    },
  };
}

const zeroXQuote = z
  .object({
    buyAmount: uint,
    sellAmount: uint.optional(),
    liquidityAvailable: z.boolean().optional(),
    issues: z
      .object({ allowance: z.object({ spender: address }).passthrough().nullish() })
      .passthrough()
      .nullish(),
    transaction: z
      .object({ to: address, data: hexData, value: uint.optional(), gas: uint.nullish() })
      .passthrough(),
  })
  .passthrough();

export async function zeroXQuoteFor(deps: Deps, request: QuoteRequest): Promise<Quote> {
  const key = deps.config.ZEROX_API_KEY;
  if (!key) throw unavailable("0x routing is not configured.");
  const query = new URLSearchParams({
    chainId: String(ROBINHOOD_CHAIN_ID),
    sellToken: request.sellToken,
    buyToken: request.buyToken,
    sellAmount: request.sellAmount,
    taker: request.taker,
    slippageBps: String(request.slippageBps),
  });
  const result = await getJson(
    deps,
    `${deps.config.ZEROX_API_URL.replace(/\/$/, "")}/swap/allowance-holder/quote?${query}`,
    { headers: { accept: "application/json", "0x-api-key": key, "0x-version": "v2" } },
    "0x",
  );
  const parsed = zeroXQuote.safeParse(result.body);
  if (!parsed.success) {
    if (result.status >= 400 && result.status < 500) throw badRequest("0x has no route for this swap.");
    throw new ApiError(502, "0x returned an invalid response.");
  }
  if (parsed.data.liquidityAvailable === false) throw badRequest("0x has no liquidity for this swap.");
  const native = request.sellToken.toLowerCase() === NATIVE_TOKEN;
  return {
    chainId: ROBINHOOD_CHAIN_ID,
    sellToken: request.sellToken,
    buyToken: request.buyToken,
    sellAmount: request.sellAmount,
    buyAmount: parsed.data.buyAmount,
    allowanceTarget: native ? null : (parsed.data.issues?.allowance?.spender ?? deps.config.ZEROX_ALLOWANCE_HOLDER),
    transaction: {
      to: parsed.data.transaction.to,
      data: parsed.data.transaction.data,
      value: native ? (parsed.data.transaction.value ?? request.sellAmount) : "0",
      gas: parsed.data.transaction.gas ?? null,
    },
  };
}
