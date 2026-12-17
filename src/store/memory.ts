import type {
  AssetRegistrationRow,
  MarketRow,
  Challenge,
  CreditJob,
  Identity,
  Session,
  Store,
} from "./types";

const ACTIVE_JOB_STATUSES = new Set<CreditJob["status"]>([
  "queued",
  "awaiting_finality",
  "processing",
  "retrying",
  "confirmation_submitted",
]);

/** In-memory store for tests and throwaway deployments. State is lost on restart. */
export class MemoryStore implements Store {
  private challenges = new Map<string, Challenge>();
  private identities = new Map<string, Identity>();
  private sessions = new Map<string, Session>();
  private jobs = new Map<string, CreditJob>();
  private registrations = new Map<string, AssetRegistrationRow>();
  private markets = new Map<string, MarketRow>();
  private cursors = new Map<string, number>();

  async init() {}
  async close() {}

  async createChallenge(challenge: Challenge) {
    this.challenges.set(challenge.id, { ...challenge });
  }

  async consumeChallenge(id: string, evmAddress: string, now: number) {
    const challenge = this.challenges.get(id);
    if (!challenge || challenge.usedAt !== null) return null;
    if (challenge.evmAddress !== evmAddress.toLowerCase() || challenge.expiresAt <= now) return null;
    challenge.usedAt = now;
    return { ...challenge };
  }

  async getIdentity(evmAddress: string) {
    const row = this.identities.get(evmAddress.toLowerCase());
    return row ? { ...row } : null;
  }

  async createIdentityIfAbsent(identity: Identity) {
    const key = identity.evmAddress.toLowerCase();
    const existing = this.identities.get(key);
    if (existing) return { ...existing };
    this.identities.set(key, { ...identity, evmAddress: key });
    return { ...identity, evmAddress: key };
  }

  async updateIdentity(evmAddress: string, patch: Partial<Omit<Identity, "evmAddress" | "createdAt">>) {
    const key = evmAddress.toLowerCase();
    const existing = this.identities.get(key);
    if (!existing) return null;
    const next = { ...existing, ...patch, updatedAt: patch.updatedAt ?? Math.floor(Date.now() / 1000) };
    this.identities.set(key, next);
    return { ...next };
  }

  async createSession(session: Session) {
    this.sessions.set(session.tokenHash, { ...session });
  }

  async getSession(tokenHash: string, now: number) {
    const session = this.sessions.get(tokenHash);
    if (!session) return null;
    if (session.expiresAt <= now) {
      this.sessions.delete(tokenHash);
      return null;
    }
    return { ...session };
  }

  async deleteSession(tokenHash: string) {
    this.sessions.delete(tokenHash);
  }

  async deleteExpired(now: number) {
    for (const [key, challenge] of this.challenges) {
      if (challenge.expiresAt <= now) this.challenges.delete(key);
    }
    for (const [key, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(key);
    }
  }

  async getCreditJob(operationId: string) {
    const job = this.jobs.get(operationId.toLowerCase());
    return job ? { ...job } : null;
  }

  async getCreditJobByTransaction(walletTransactionHash: string) {
    const target = BigInt(walletTransactionHash);
    for (const job of this.jobs.values()) {
      if (BigInt(job.walletTransactionHash) === target) return { ...job };
    }
    return null;
  }

  async createCreditJob(job: CreditJob) {
    const key = job.operationId.toLowerCase();
    const existing = this.jobs.get(key);
    if (existing) return { job: { ...existing }, created: false };
    this.jobs.set(key, { ...job, operationId: key });
    return { job: { ...job, operationId: key }, created: true };
  }

  async updateCreditJob(operationId: string, patch: Partial<Omit<CreditJob, "operationId" | "createdAt">>) {
    const key = operationId.toLowerCase();
    const existing = this.jobs.get(key);
    if (!existing) return null;
    const next = { ...existing, ...patch, updatedAt: patch.updatedAt ?? Math.floor(Date.now() / 1000) };
    this.jobs.set(key, next);
    return { ...next };
  }

  async claimDueCreditJobs(now: number, limit: number, leaseSeconds: number) {
    const claimed: CreditJob[] = [];
    for (const job of this.jobs.values()) {
      if (claimed.length >= limit) break;
      if (!ACTIVE_JOB_STATUSES.has(job.status)) continue;
      if (job.nextRunAt > now || job.leaseUntil > now) continue;
      job.leaseUntil = now + leaseSeconds;
      claimed.push({ ...job });
    }
    return claimed;
  }

  async getAssetRegistration(assetId: string) {
    const row = this.registrations.get(assetId.toLowerCase());
    return row ? { ...row } : null;
  }

  async upsertAssetRegistration(row: AssetRegistrationRow) {
    this.registrations.set(row.assetId.toLowerCase(), { ...row, assetId: row.assetId.toLowerCase() });
  }

  async upsertMarket(row: MarketRow) {
    this.markets.set(`${row.chainId}:${row.poolId.toLowerCase()}`, { ...row, poolId: row.poolId.toLowerCase() });
  }

  async listMarkets(chainId?: number) {
    return [...this.markets.values()].filter((m) => chainId === undefined || m.chainId === chainId).map((m) => ({ ...m }));
  }

  async getIndexCursor(key: string) {
    return this.cursors.get(key) ?? null;
  }

  async setIndexCursor(key: string, block: number) {
    this.cursors.set(key, block);
  }
}
