import { recoverMessageAddress } from "viem";
import { z } from "zod";
import { ROBINHOOD_CHAIN_ID } from "../config";
import type { Deps } from "../deps";
import { unixSeconds } from "../deps";
import { ZERO_ADDRESS, type MarketInfo } from "../chain/evm";
import { badRequest, notFound } from "../errors";
import { BYTES32_PATTERN, SIGNATURE_PATTERN, toHex } from "../lib/hex";
import type { AssetRegistrationRow } from "../store/types";

export const AUTHORIZATION_WINDOW_SECONDS = 10 * 60;

export const registrationInput = z
  .object({
    transactionHash: z.string().regex(BYTES32_PATTERN),
    authorizationTimestamp: z.number().int().min(1),
    signature: z.string().regex(SIGNATURE_PATTERN),
  })
  .strict();

export type RegistrationStatus =
  | "not_started"
  | "pending"
  | "submitted"
  | "confirmed"
  | "failed"
  | "recovery_required"
  | "unavailable";

export interface PoolAsset {
  assetId: string;
  sourceChainId: number;
  sourceToken: string;
  name: string;
  symbol: string;
  decimals: number;
  status: RegistrationStatus;
  representationAddress: string | null;
  transactionHash: string | null;
  message: string;
}

export interface PoolAssets {
  poolId: string;
  crossChainReady: boolean;
  assets: PoolAsset[];
}

/** The exact text the creator signs; must match the web client. */
export function registrationMessage(poolId: string, transactionHash: string, issuedAt: number): string {
  return [
    "Nullpools pool asset registration",
    `Source chain: ${ROBINHOOD_CHAIN_ID}`,
    `Pool ID: ${poolId.toLowerCase()}`,
    `Creation transaction: ${transactionHash.toLowerCase()}`,
    `Issued at: ${issuedAt}`,
  ].join("\n");
}

const MAX_SUBMIT_ATTEMPTS = 5;
const SUBMIT_COOLDOWN_SECONDS = 120;

export class PoolService {
  constructor(private readonly deps: Deps) {}

  private async market(poolId: string): Promise<MarketInfo> {
    if (!BYTES32_PATTERN.test(poolId)) throw badRequest("Invalid pool identifier.");
    const market = await this.deps.evm.getMarket(poolId.toLowerCase());
    if (!market) throw notFound("Pool is not registered on Robinhood Chain.");
    return market;
  }

  private sides(market: MarketInfo) {
    return [
      { token: market.currency0, assetId: market.assetId0 },
      { token: market.currency1, assetId: market.assetId1 },
    ];
  }

  async read(poolId: string): Promise<PoolAssets> {
    const market = await this.market(poolId);
    return await this.describe(poolId.toLowerCase(), market);
  }

  async register(poolId: string, payload: unknown): Promise<PoolAssets> {
    const parsed = registrationInput.safeParse(payload);
    if (!parsed.success) throw badRequest("Invalid registration request.");
    const input = parsed.data;
    const id = poolId.toLowerCase();
    const market = await this.market(id);

    const now = unixSeconds(this.deps);
    if (Math.abs(now - input.authorizationTimestamp) > AUTHORIZATION_WINDOW_SECONDS) {
      throw badRequest("The registration authorization has expired.");
    }

    const created = await this.deps.evm.verifyPoolCreation(input.transactionHash.toLowerCase(), id);
    if (!created) throw badRequest("The pool creation transaction is not confirmed for this pool.");

    let signer: string;
    try {
      signer = await recoverMessageAddress({
        message: registrationMessage(id, input.transactionHash, input.authorizationTimestamp),
        signature: input.signature as `0x${string}`,
      });
    } catch {
      throw badRequest("Invalid registration signature.");
    }
    if (signer.toLowerCase() !== market.creator.toLowerCase()) {
      throw badRequest("The registration signature is not from the pool creator.");
    }

    for (const side of this.sides(market)) await this.ensureSubmitted(id, side.assetId, side.token);
    return await this.describe(id, market);
  }

  private async tokenMeta(token: string) {
    if (token.toLowerCase() === ZERO_ADDRESS) return { name: "Ether", symbol: "ETH", decimals: 18 };
    return await this.deps.evm.getTokenMetadata(token);
  }

  private async ensureSubmitted(poolId: string, assetId: string, token: string) {
    const { starknet } = this.deps;
    if (!starknet.oappConfigured || !starknet.serviceAccountConfigured) return;
    const onchain = await starknet.getAsset(BigInt(assetId));
    if (onchain.representation !== 0n) return;

    const vault = await this.deps.evm.getVaultAsset(assetId);
    if (!vault || !vault.registered || !vault.enabled) return;
    if (vault.originalToken.toLowerCase() !== token.toLowerCase()) return;

    const existing = await this.deps.store.getAssetRegistration(assetId);
    const now = unixSeconds(this.deps);
    if (existing) {
      if (existing.status === "recovery_required") return;
      const recent = now - existing.updatedAt < SUBMIT_COOLDOWN_SECONDS;
      if ((existing.status === "pending" || existing.status === "submitted") && recent) return;
      if (existing.attempts >= MAX_SUBMIT_ATTEMPTS) {
        await this.deps.store.upsertAssetRegistration({
          ...existing,
          status: "recovery_required",
          message: "Registration needs manual recovery after repeated failures.",
          updatedAt: now,
        });
        return;
      }
    }

    const attempts = (existing?.attempts ?? 0) + 1;
    const base: AssetRegistrationRow = {
      assetId,
      poolId,
      status: "pending",
      transactionHash: existing?.transactionHash ?? null,
      message: "Submitting representation registration.",
      attempts,
      updatedAt: now,
    };
    await this.deps.store.upsertAssetRegistration(base);

    try {
      const meta = await this.tokenMeta(token);
      const transactionHash = await starknet.registerAsset({
        assetId: BigInt(assetId),
        originalToken: BigInt(token),
        name: meta.name,
        symbol: meta.symbol,
        decimals: meta.decimals,
      });
      await this.deps.store.upsertAssetRegistration({
        ...base,
        status: "submitted",
        transactionHash,
        message: "Registration submitted to Starknet.",
        updatedAt: unixSeconds(this.deps),
      });
    } catch (error) {
      await this.deps.store.upsertAssetRegistration({
        ...base,
        status: "failed",
        message: error instanceof Error ? error.message.slice(0, 200) : "Registration failed.",
        updatedAt: unixSeconds(this.deps),
      });
    }
  }

  private async describe(poolId: string, market: MarketInfo): Promise<PoolAssets> {
    const { starknet, evm, store } = this.deps;
    const assets: PoolAsset[] = [];
    for (const side of this.sides(market)) {
      const meta = await this.tokenMeta(side.token);
      const base = {
        assetId: side.assetId.toLowerCase(),
        sourceChainId: ROBINHOOD_CHAIN_ID,
        sourceToken: side.token.toLowerCase(),
        ...meta,
      };
      if (!starknet.oappConfigured) {
        assets.push({ ...base, status: "unavailable", representationAddress: null, transactionHash: null, message: "The Starknet OApp is not configured." });
        continue;
      }
      const onchain = await starknet.getAsset(BigInt(side.assetId));
      if (onchain.representation !== 0n) {
        const row = await store.getAssetRegistration(base.assetId);
        if (row && row.status !== "confirmed") await store.upsertAssetRegistration({ ...row, status: "confirmed", message: "Representation registered.", updatedAt: unixSeconds(this.deps) });
        assets.push({ ...base, status: "confirmed", representationAddress: toHex(onchain.representation), transactionHash: row?.transactionHash ?? null, message: "Representation registered on Starknet." });
        continue;
      }
      const vault = await evm.getVaultAsset(side.assetId);
      if (!vault || !vault.registered || !vault.enabled) {
        assets.push({ ...base, status: "unavailable", representationAddress: null, transactionHash: null, message: "The asset is not enabled in the Robinhood vault." });
        continue;
      }
      const row = await store.getAssetRegistration(base.assetId);
      assets.push({
        ...base,
        status: row ? row.status : "not_started",
        representationAddress: null,
        transactionHash: row?.transactionHash ?? null,
        message: row?.message ?? "Registration has not started.",
      });
    }
    return { poolId, crossChainReady: assets.every((asset) => asset.status === "confirmed"), assets };
  }
}

