export type DeploymentStatus = "not_deployed" | "pending" | "deployed" | "failed";
export type ViewingKeyStatus = "unregistered" | "registered" | "failed";
export type AccountStatus = "creating" | "initializing" | "ready" | "recovery_required";

export interface Challenge {
  id: string;
  evmAddress: string;
  expiresAt: number; // unix seconds
  usedAt: number | null;
}

export interface Identity {
  evmAddress: string;
  starknetAddress: string;
  publicKey: string;
  encryptedKey: string;
  deploymentStatus: DeploymentStatus;
  deploymentTransactionHash: string | null;
  viewingKeyStatus: ViewingKeyStatus;
  createdAt: number;
  updatedAt: number;
}

export interface Session {
  tokenHash: string;
  evmAddress: string;
  expiresAt: number;
}

export type CreditJobStatus =
  | "queued"
  | "awaiting_finality"
  | "processing"
  | "retrying"
  | "confirmation_submitted"
  | "completed"
  | "rejected"
  | "recovery_required";

export interface CreditJob {
  operationId: string;
  evmAddress: string;
  walletTransactionHash: string;
  confirmationTransactionHash: string | null;
  status: CreditJobStatus;
  attempts: number;
  lastError: string | null;
  nextRunAt: number; // unix seconds
  leaseUntil: number; // unix seconds, 0 when unleased
  createdAt: number;
  updatedAt: number;
}

export type AssetRegistrationStatus =
  | "pending"
  | "submitted"
  | "confirmed"
  | "failed"
  | "recovery_required";

export interface AssetRegistrationRow {
  assetId: string;
  poolId: string;
  status: AssetRegistrationStatus;
  transactionHash: string | null;
  message: string;
  attempts: number;
  updatedAt: number;
}

export interface Store {
  init(): Promise<void>;
  close(): Promise<void>;

  createChallenge(challenge: Challenge): Promise<void>;
  /** Marks the challenge used and returns it, only if it matches, is unused and unexpired. */
  consumeChallenge(id: string, evmAddress: string, now: number): Promise<Challenge | null>;

  getIdentity(evmAddress: string): Promise<Identity | null>;
  /** Inserts when absent; always returns the stored row (the first writer wins). */
  createIdentityIfAbsent(identity: Identity): Promise<Identity>;
  updateIdentity(evmAddress: string, patch: Partial<Omit<Identity, "evmAddress" | "createdAt">>): Promise<Identity | null>;

  createSession(session: Session): Promise<void>;
  getSession(tokenHash: string, now: number): Promise<Session | null>;
  deleteSession(tokenHash: string): Promise<void>;
  deleteExpired(now: number): Promise<void>;

  getCreditJob(operationId: string): Promise<CreditJob | null>;
  getCreditJobByTransaction(walletTransactionHash: string): Promise<CreditJob | null>;
  createCreditJob(job: CreditJob): Promise<{ job: CreditJob; created: boolean }>;
  updateCreditJob(operationId: string, patch: Partial<Omit<CreditJob, "operationId" | "createdAt">>): Promise<CreditJob | null>;
  /** Leases jobs that are due for work so concurrent workers never process the same job. */
  claimDueCreditJobs(now: number, limit: number, leaseSeconds: number): Promise<CreditJob[]>;

  getAssetRegistration(assetId: string): Promise<AssetRegistrationRow | null>;
  upsertAssetRegistration(row: AssetRegistrationRow): Promise<void>;
}
