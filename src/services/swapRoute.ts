import { z } from "zod";
import type { Deps } from "../deps";
import { ApiError, badRequest, unavailable } from "../errors";

/**
 * "Private route": a thin, validated proxy to the SimpleSwap v3 API (header `x-api-key`).
 * The key stays on the server and the user's IP is never forwarded (no `x-client-ip`). Nothing is
 * stored or logged here: payout addresses are one-time wallets, and the exchange keeps its own records.
 *
 * Assets are identified by `ticker` + `network` (for example `eth` on `base`, `strk` on `starknet`).
 * Clients read the supported list from `currencies()`.
 *
 * The response bodies are documented only as `{ result, traceId }`, so field names are read from a
 * short list of candidates and the call fails loudly if none match.
 */

const slug = z.string().regex(/^[a-z0-9_-]{2,30}$/, "must be a lowercase ticker or network id");
const amount = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,17})(?:\.[0-9]{1,18})?$/, "must be a decimal amount")
  .refine((v) => Number(v) > 0, "must be greater than zero");
const walletAddress = z.string().regex(/^[A-Za-z0-9]{20,100}$/, "must be a wallet address");
const memo = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "invalid memo").optional();
const pair = { tickerFrom: slug, networkFrom: slug, tickerTo: slug, networkTo: slug };

export const rangeRequest = z.object(pair).strict();
export const estimateRequest = z.object({ ...pair, amount }).strict();
export const exchangeRequest = z
  .object({ ...pair, amount, addressTo: walletAddress, userRefundAddress: walletAddress.optional(), extraIdTo: memo, userRefundExtraId: memo })
  .strict();
export const confirmRequest = z
  .object({
    txFrom: z.string().regex(/^[A-Za-z0-9]{10,100}$/, "invalid transaction hash"),
    depositAddress: walletAddress,
    targetAddress: walletAddress,
  })
  .strict();
const exchangeId = z.string().regex(/^[a-zA-Z0-9_-]{4,60}$/, "invalid exchange id");

export interface RouteCurrency {
  ticker: string;
  network: string;
  name: string;
  hasExtraId: boolean;
  enabled: boolean;
  floating: boolean;
  /** Address pattern published by the exchange for this asset. */
  addressPattern: string | null;
}
export interface RouteRange { min: string | null; max: string | null }
export interface RouteEstimate { toAmount: string }
export interface RouteExchange {
  id: string;
  depositAddress: string;
  payoutAddress: string | null;
  fromAmount: string | null;
  toAmount: string | null;
  status: string | null;
}
export interface RouteState {
  id: string;
  status: string;
  finished: boolean;
  failed: boolean;
  payinHash: string | null;
  payoutHash: string | null;
  amountFrom: string | null;
  amountTo: string | null;
}

const FINISHED = new Set(["finished", "completed", "success"]);
const FAILED = new Set(["failed", "refunded", "expired", "cancelled", "canceled", "overdue"]);

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : null);
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const first = (o: Record<string, unknown>, keys: string[]): string | null => {
  for (const k of keys) {
    const v = str(o[k]);
    if (v) return v;
  }
  return null;
};
const unwrap = (body: unknown): unknown => (isObj(body) && "result" in body ? body.result : body);

export class SwapRoute {
  private currencyCache: { at: number; list: RouteCurrency[] } | null = null;

  constructor(private readonly deps: Deps) {}

  get configured() {
    return Boolean(this.deps.config.SIMPLESWAP_API_KEY);
  }

  private async call(path: string, init: { method?: "GET" | "POST" | "PUT"; query?: Record<string, string>; body?: unknown } = {}): Promise<unknown> {
    const key = this.deps.config.SIMPLESWAP_API_KEY;
    if (!key) throw unavailable("The private route is not configured.");
    const url = new URL(path, this.deps.config.SIMPLESWAP_API_URL);
    for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
    let response: Response;
    try {
      response = await this.deps.fetch(url.toString(), {
        method: init.method ?? "GET",
        headers: { "content-type": "application/json", accept: "application/json", "x-api-key": key },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new ApiError(502, "The exchange service is unavailable.");
    }
    const body = await response.json().catch(() => null);
    if (response.status === 429) throw new ApiError(429, "The exchange service is busy. Try again shortly.", { retryAfter: 10 });
    if (response.status === 401 || response.status === 403) throw unavailable("The private route is not available right now.");
    if (response.status === 404) throw new ApiError(404, "The exchange service has no such pair or order.");
    if (response.status >= 500) throw new ApiError(502, "The exchange service is unavailable.");
    if (response.status >= 400) {
      const o = isObj(body) ? body : {};
      const message = first(isObj(o.error) ? o.error : {}, ["message"]) ?? first(o, ["message", "error", "description"]) ?? "The exchange service rejected the request.";
      throw badRequest(message.split(key).join("***").slice(0, 200));
    }
    return unwrap(body);
  }

  async currencies(): Promise<{ currencies: RouteCurrency[] }> {
    const now = this.deps.now();
    if (this.currencyCache && now - this.currencyCache.at < 10 * 60_000) return { currencies: this.currencyCache.list };
    const body = await this.call("/v3/currencies");
    if (!Array.isArray(body)) throw new ApiError(502, "The exchange service returned an unexpected currency list.");
    const list: RouteCurrency[] = [];
    for (const raw of body) {
      if (!isObj(raw)) continue;
      const ticker = first(raw, ["ticker", "symbol"])?.toLowerCase();
      const network = first(raw, ["network"])?.toLowerCase();
      if (!ticker || !network || !/^[a-z0-9_-]{2,30}$/.test(ticker) || !/^[a-z0-9_-]{2,30}$/.test(network)) continue;
      list.push({
        ticker, network, name: first(raw, ["name"]) ?? ticker, hasExtraId: raw.hasExtraId === true,
        enabled: raw.enabled !== false, floating: raw.isAvailableFloat !== false,
        addressPattern: first(raw, ["validationAddress"]),
      });
    }
    if (list.length === 0) throw new ApiError(502, "The exchange service returned an empty currency list.");
    this.currencyCache = { at: now, list };
    return { currencies: list };
  }

  private flow(p: z.infer<typeof rangeRequest>): Record<string, string> {
    return { tickerFrom: p.tickerFrom, networkFrom: p.networkFrom, tickerTo: p.tickerTo, networkTo: p.networkTo, fixed: "false", reverse: "false" };
  }

  async range(input: unknown): Promise<RouteRange> {
    const p = parse(rangeRequest, input);
    const b = this.record(await this.call("/v3/ranges", { query: this.flow(p) }), "range");
    return { min: first(b, ["min", "minAmount", "minimum"]), max: first(b, ["max", "maxAmount", "maximum"]) };
  }

  async estimate(input: unknown): Promise<RouteEstimate> {
    const p = parse(estimateRequest, input);
    const body = await this.call("/v3/estimates", { query: { ...this.flow(p), amount: p.amount } });
    const toAmount = isObj(body)
      ? first(body, ["estimatedAmount", "amountTo", "toAmount", "estimate", "amount", "result"])
      : str(body);
    if (!toAmount || !(Number(toAmount) > 0)) throw new ApiError(502, "The exchange service returned no estimate.");
    return { toAmount };
  }

  async createExchange(input: unknown): Promise<RouteExchange> {
    const p = parse(exchangeRequest, input);
    await this.checkPair(p);
    const b = this.record(
      await this.call("/v3/exchanges", {
        method: "POST",
        body: { ...this.flow(p), fixed: false, reverse: false, amount: p.amount, addressTo: p.addressTo, ...(p.userRefundAddress ? { userRefundAddress: p.userRefundAddress } : {}), ...(p.extraIdTo ? { extraIdTo: p.extraIdTo } : {}), ...(p.userRefundExtraId ? { userRefundExtraId: p.userRefundExtraId } : {}) },
      }),
      "exchange",
    );
    const id = first(b, ["publicId", "id"]);
    const depositAddress = first(b, ["providerUserDepositAddress", "depositAddress", "addressFrom", "payinAddress"]);
    if (!id || !depositAddress) throw new ApiError(502, "The exchange service returned an incomplete order.");
    // If the order says where it pays out, it must be the wallet we asked for.
    const payoutAddress = first(b, ["addressTo", "targetAddress", "payoutAddress"]);
    if (payoutAddress && payoutAddress.toLowerCase() !== p.addressTo.toLowerCase()) {
      throw new ApiError(502, "The exchange service changed the payout address.");
    }
    return {
      id, depositAddress, payoutAddress,
      fromAmount: first(b, ["amountFrom", "amount", "expectedAmountFrom"]),
      toAmount: first(b, ["amountTo", "expectedAmountTo", "estimatedAmount"]),
      status: first(b, ["status"]),
    };
  }

  /** Rejects unsupported assets and wrongly formatted addresses before an order exists. */
  private async checkPair(p: z.infer<typeof exchangeRequest>): Promise<void> {
    const { currencies } = await this.currencies();
    const find = (ticker: string, network: string) => currencies.find((c) => c.ticker === ticker && c.network === network);
    const from = find(p.tickerFrom, p.networkFrom);
    const to = find(p.tickerTo, p.networkTo);
    if (!from || !to || !from.enabled || !to.enabled || !from.floating || !to.floating) throw badRequest("This pair is not available.");
    if (to.hasExtraId && !p.extraIdTo) throw badRequest(`${to.name} needs a memo.`);
    const matches = (pattern: string | null, value: string) => {
      if (!pattern) return true;
      try { return new RegExp(pattern).test(value); } catch { return true; }
    };
    if (!matches(to.addressPattern, p.addressTo)) throw badRequest(`The payout address is not a valid ${to.name} address.`);
    if (p.userRefundAddress && !matches(from.addressPattern, p.userRefundAddress)) throw badRequest(`The refund address is not a valid ${from.name} address.`);
  }

  /** Tells the exchange that the deposit was sent so it does not wait for detection. */
  async confirm(idInput: string, input: unknown): Promise<{ ok: true }> {
    const publicId = parse(exchangeId, idInput);
    const p = parse(confirmRequest, input);
    await this.call("/v3/exchanges", {
      method: "PUT",
      body: { publicId, txFrom: p.txFrom, providerUserDepositAddress: p.depositAddress, targetAddress: p.targetAddress },
    });
    return { ok: true };
  }

  async state(idInput: string): Promise<RouteState> {
    const id = parse(exchangeId, idInput);
    const b = this.record(await this.call(`/v3/exchanges/${encodeURIComponent(id)}`), "exchange");
    const status = first(b, ["status"])?.toLowerCase();
    if (!status) throw new ApiError(502, "The exchange service returned no status.");
    return {
      id,
      status,
      finished: FINISHED.has(status),
      failed: FAILED.has(status),
      payinHash: first(b, ["txFrom", "payinHash"]),
      payoutHash: first(b, ["txTo", "payoutHash"]),
      amountFrom: first(b, ["amountFrom", "amount"]),
      amountTo: first(b, ["amountTo", "estimatedAmount"]),
    };
  }

  private record(body: unknown, what: string): Record<string, unknown> {
    if (!isObj(body)) throw new ApiError(502, `The exchange service returned an unexpected ${what} answer.`);
    return body;
  }
}

function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input);
  if (!r.success) throw badRequest(r.error.issues[0]?.message ?? "Invalid request.");
  return r.data;
}
