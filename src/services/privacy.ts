import { getAddress, verifyTypedData } from "viem";
import { z } from "zod";
import { ROBINHOOD_CHAIN_ID } from "../config";
import type { Deps } from "../deps";
import { unixSeconds } from "../deps";
import { ApiError, badRequest, conflict, forbidden, notFound, unauthorized, unavailable } from "../errors";
import { decryptSecret, encryptSecret, randomHex, sha256Hex } from "../lib/crypto";
import { ADDRESS_PATTERN, BYTES32_PATTERN, FELT_PATTERN, SIGNATURE_PATTERN, toHex } from "../lib/hex";
import { computeAccountAddress, generateStarkKeyPair } from "../chain/starknet";
import type { AccountStatus, CreditJob, Identity } from "../store/types";

export const SESSION_COOKIE = "nullpools_session";

const domain = { name: "Nullpools Privacy Account", version: "1", chainId: ROBINHOOD_CHAIN_ID } as const;
const authorizationTypes = {
  PrivacyAccountAuthorization: [
    { name: "wallet", type: "address" },
    { name: "challengeId", type: "bytes32" },
    { name: "purpose", type: "string" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;
const PURPOSE = "Authorize access to my Nullpools privacy account";

const challengeInput = z.object({ evmAddress: z.string().regex(ADDRESS_PATTERN) }).strict();
const authorizeInput = z
  .object({
    challengeId: z.string().regex(BYTES32_PATTERN),
    evmAddress: z.string().regex(ADDRESS_PATTERN),
    signature: z.string().regex(SIGNATURE_PATTERN),
  })
  .strict();
const creditInput = z
  .object({ evmAddress: z.string().regex(ADDRESS_PATTERN), transactionHash: z.string().regex(FELT_PATTERN) })
  .strict();

export interface AccountView {
  accountStatus: AccountStatus;
  starknetAddress: string;
  deploymentStatus: Identity["deploymentStatus"];
  viewingKeyStatus: Identity["viewingKeyStatus"];
}

export function accountStatusFor(identity: Pick<Identity, "deploymentStatus">): AccountStatus {
  switch (identity.deploymentStatus) {
    case "not_deployed":
      return "creating";
    case "pending":
      return "initializing";
    case "deployed":
      return "ready";
    case "failed":
      return "recovery_required";
  }
}

export function viewOf(identity: Identity): AccountView {
  return {
    accountStatus: accountStatusFor(identity),
    starknetAddress: identity.starknetAddress,
    deploymentStatus: identity.deploymentStatus,
    // The STRK20 viewing-key registration ABI is not wired in yet, so this never claims "registered".
    viewingKeyStatus: identity.viewingKeyStatus,
  };
}

export type SettlementStatus = "pending_strk20_credit" | "confirmation_submitted" | "completed";

export class PrivacyService {
  constructor(private readonly deps: Deps) {}

  private keyOrThrow(): string {
    const key = this.deps.config.KEY_ENCRYPTION_KEY;
    if (!key) throw unavailable("Server-side key encryption is not configured.");
    return key;
  }

  async createChallenge(payload: unknown) {
    const parsed = challengeInput.safeParse(payload);
    if (!parsed.success) throw badRequest("Invalid Robinhood wallet address.");
    const wallet = getAddress(parsed.data.evmAddress);
    const id = `0x${randomHex(32)}`;
    const now = unixSeconds(this.deps);
    const expiresAt = now + this.deps.config.CHALLENGE_TTL_SECONDS;
    await this.deps.store.createChallenge({ id, evmAddress: wallet.toLowerCase(), expiresAt, usedAt: null });
    const typedData = {
      types: { EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }], ...authorizationTypes },
      primaryType: "PrivacyAccountAuthorization",
      domain,
      message: { wallet, challengeId: id, purpose: PURPOSE, expiresAt: String(expiresAt) },
    };
    return { challengeId: id, typedData: JSON.stringify(typedData), expiresAt };
  }

  async authorize(payload: unknown): Promise<{ token: string; account: AccountView; maxAge: number }> {
    const parsed = authorizeInput.safeParse(payload);
    if (!parsed.success) throw badRequest("Invalid authorization request.");
    const key = this.keyOrThrow();
    const classHash = this.deps.config.STARKNET_ACCOUNT_CLASS_HASH;
    if (!classHash) throw unavailable("The Starknet account class is not configured.");

    const wallet = getAddress(parsed.data.evmAddress);
    const now = unixSeconds(this.deps);
    const challenge = await this.deps.store.consumeChallenge(parsed.data.challengeId.toLowerCase(), wallet, now);
    if (!challenge) throw unauthorized("The challenge is invalid or expired.");

    const valid = await verifyTypedData({
      address: wallet,
      domain,
      types: authorizationTypes,
      primaryType: "PrivacyAccountAuthorization",
      message: { wallet, challengeId: challenge.id as `0x${string}`, purpose: PURPOSE, expiresAt: BigInt(challenge.expiresAt) },
      signature: parsed.data.signature as `0x${string}`,
    }).catch(() => false);
    if (!valid) throw unauthorized("The signature is invalid.");

    const lowerWallet = wallet.toLowerCase();
    let identity = await this.deps.store.getIdentity(lowerWallet);
    if (!identity) {
      const keys = generateStarkKeyPair();
      const created: Identity = {
        evmAddress: lowerWallet,
        starknetAddress: computeAccountAddress(classHash, keys.publicKey),
        publicKey: keys.publicKey,
        encryptedKey: encryptSecret(key, Buffer.from(keys.privateKey), `identity:${lowerWallet}`),
        deploymentStatus: "not_deployed",
        deploymentTransactionHash: null,
        viewingKeyStatus: "unregistered",
        createdAt: now,
        updatedAt: now,
      };
      identity = await this.deps.store.createIdentityIfAbsent(created);
    }
    identity = await this.refreshDeployment(identity, classHash);

    const token = randomHex(32);
    const maxAge = this.deps.config.SESSION_TTL_SECONDS;
    await this.deps.store.createSession({ tokenHash: sha256Hex(token), evmAddress: lowerWallet, expiresAt: now + maxAge });
    return { token, account: viewOf(identity), maxAge };
  }

  /** Moves the deployment state forward from onchain facts; never trusts the stored value alone. */
  private async refreshDeployment(identity: Identity, classHash: string): Promise<Identity> {
    const { starknet, store } = this.deps;
    if (identity.deploymentStatus === "deployed") return identity;
    try {
      const deployedClass = await starknet.getClassHashAt(identity.starknetAddress);
      if (deployedClass !== null) {
        return (await store.updateIdentity(identity.evmAddress, { deploymentStatus: "deployed" })) ?? identity;
      }
      if (identity.deploymentStatus === "pending" && identity.deploymentTransactionHash) {
        const receipt = await starknet.getTransactionReceipt(identity.deploymentTransactionHash);
        if (receipt?.executionStatus === "REVERTED") {
          return (await store.updateIdentity(identity.evmAddress, { deploymentStatus: "failed" })) ?? identity;
        }
        return identity;
      }
      if (identity.deploymentStatus === "not_deployed" && starknet.serviceAccountConfigured) {
        const transactionHash = await starknet.deployAccount({ classHash, publicKey: identity.publicKey });
        return (
          (await store.updateIdentity(identity.evmAddress, { deploymentStatus: "pending", deploymentTransactionHash: transactionHash })) ??
          identity
        );
      }
    } catch (error) {
      if (error instanceof ApiError && error.status !== 503) throw error;
      // Deployment is retried on the next call; the account stays in its current state.
    }
    return identity;
  }

  async session(token: string | undefined): Promise<{ identity: Identity; tokenHash: string }> {
    if (!token || !/^[0-9a-f]{64}$/.test(token)) throw unauthorized("The session is missing or expired.");
    const tokenHash = sha256Hex(token);
    const session = await this.deps.store.getSession(tokenHash, unixSeconds(this.deps));
    if (!session) throw unauthorized("The session is missing or expired.");
    const identity = await this.deps.store.getIdentity(session.evmAddress);
    if (!identity) throw unauthorized("The session is missing or expired.");
    return { identity, tokenHash };
  }

  async me(token: string | undefined): Promise<AccountView> {
    const { identity } = await this.session(token);
    const classHash = this.deps.config.STARKNET_ACCOUNT_CLASS_HASH;
    return viewOf(classHash ? await this.refreshDeployment(identity, classHash) : identity);
  }

  async logout(token: string | undefined) {
    if (token && /^[0-9a-f]{64}$/.test(token)) await this.deps.store.deleteSession(sha256Hex(token));
  }

  /** Decrypts the account key; used only by server-side signing paths, never returned to clients. */
  decryptAccountKey(identity: Identity): string {
    return decryptSecret(this.keyOrThrow(), identity.encryptedKey, `identity:${identity.evmAddress}`).toString();
  }

  private async verifiedSettlement(identity: Identity, operationIdHex: string) {
    if (!BYTES32_PATTERN.test(operationIdHex)) throw badRequest("Invalid operation identifier.");
    const { starknet, evm } = this.deps;
    if (!starknet.oappConfigured || !evm.routerConfigured) throw unavailable("Settlement configuration is unavailable.");
    const settlement = await starknet.getSettlement(BigInt(operationIdHex));
    if (settlement.status === 0) throw notFound("No settlement exists for this operation.");
    const mapped = await evm.getStarknetRecipient(identity.evmAddress);
    if (mapped === 0n || mapped !== settlement.recipient) throw forbidden("The wallet is not mapped to this Starknet recipient.");
    return settlement;
  }

  async settlement(token: string | undefined, operationIdHex: string) {
    const { identity } = await this.session(token);
    const settlement = await this.verifiedSettlement(identity, operationIdHex);
    const operationId = operationIdHex.toLowerCase();
    const job = await this.deps.store.getCreditJob(operationId);
    const status: SettlementStatus =
      settlement.status === 2 || job?.status === "completed"
        ? "completed"
        : job?.status === "confirmation_submitted"
          ? "confirmation_submitted"
          : "pending_strk20_credit";
    return {
      operationId,
      evmAddress: identity.evmAddress,
      status,
      recipient: toHex(settlement.recipient),
      representation: toHex(settlement.representation),
      amount: settlement.amount.toString(),
      walletTransactionHash: job?.walletTransactionHash ?? null,
      confirmationTransactionHash: job?.confirmationTransactionHash ?? null,
      creditJobStatus: job?.status ?? null,
      liveTransactionsEnabled: this.deps.config.CREDIT_PROCESSING_ENABLED,
    };
  }

  async submitCredit(token: string | undefined, operationIdHex: string, payload: unknown) {
    const { identity } = await this.session(token);
    if (!BYTES32_PATTERN.test(operationIdHex)) throw badRequest("Invalid operation identifier.");
    const parsed = creditInput.safeParse(payload);
    if (!parsed.success) throw badRequest("Invalid transaction hash.");
    if (parsed.data.evmAddress.toLowerCase() !== identity.evmAddress) throw forbidden("The wallet does not match the session.");
    if (!this.deps.config.CREDIT_PROCESSING_ENABLED) throw unavailable("Mainnet credit processing is disabled.");
    const settlement = await this.verifiedSettlement(identity, operationIdHex);

    const operationId = operationIdHex.toLowerCase();
    const walletTransactionHash = toHex(BigInt(parsed.data.transactionHash));
    const store = this.deps.store;

    const existing = await store.getCreditJob(operationId);
    if (existing) {
      if (existing.walletTransactionHash !== walletTransactionHash) throw conflict("The operation is already bound to a different credit transaction.");
      return existing;
    }
    if (settlement.status === 2) throw conflict("The settlement is already credited.");
    const byTransaction = await store.getCreditJobByTransaction(walletTransactionHash);
    if (byTransaction) throw conflict("The transaction is already bound to a different operation.");

    const now = unixSeconds(this.deps);
    const job: CreditJob = {
      operationId,
      evmAddress: identity.evmAddress,
      walletTransactionHash,
      confirmationTransactionHash: null,
      status: "queued",
      attempts: 0,
      lastError: null,
      nextRunAt: now,
      leaseUntil: 0,
      createdAt: now,
      updatedAt: now,
    };
    const result = await store.createCreditJob(job);
    if (!result.created && result.job.walletTransactionHash !== walletTransactionHash) {
      throw conflict("The operation is already bound to a different credit transaction.");
    }
    return result.job;
  }
}
