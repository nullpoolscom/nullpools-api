import pg from "pg";
import { MIGRATIONS } from "./schema";
import type {
  AssetRegistrationRow,
  MarketRow,
  Challenge,
  CreditJob,
  Identity,
  Session,
  Store,
} from "./types";

type Row = Record<string, unknown>;

const num = (value: unknown) => Number(value);
const nullableString = (value: unknown) => (value === null || value === undefined ? null : String(value));

const ACTIVE_STATUSES = ["queued", "awaiting_finality", "processing", "retrying", "confirmation_submitted"];

const IDENTITY_COLUMNS: Record<string, string> = {
  starknetAddress: "starknet_address",
  publicKey: "public_key",
  encryptedKey: "encrypted_key",
  deploymentStatus: "deployment_status",
  deploymentTransactionHash: "deployment_transaction_hash",
  viewingKeyStatus: "viewing_key_status",
  updatedAt: "updated_at",
};

const JOB_COLUMNS: Record<string, string> = {
  evmAddress: "evm_address",
  walletTransactionHash: "wallet_transaction_hash",
  confirmationTransactionHash: "confirmation_transaction_hash",
  status: "status",
  attempts: "attempts",
  lastError: "last_error",
  nextRunAt: "next_run_at",
  leaseUntil: "lease_until",
  updatedAt: "updated_at",
};

function toIdentity(row: Row): Identity {
  return {
    evmAddress: String(row.evm_address),
    starknetAddress: String(row.starknet_address),
    publicKey: String(row.public_key),
    encryptedKey: String(row.encrypted_key),
    deploymentStatus: String(row.deployment_status) as Identity["deploymentStatus"],
    deploymentTransactionHash: nullableString(row.deployment_transaction_hash),
    viewingKeyStatus: String(row.viewing_key_status) as Identity["viewingKeyStatus"],
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function toJob(row: Row): CreditJob {
  return {
    operationId: String(row.operation_id),
    evmAddress: String(row.evm_address),
    walletTransactionHash: String(row.wallet_transaction_hash),
    confirmationTransactionHash: nullableString(row.confirmation_transaction_hash),
    status: String(row.status) as CreditJob["status"],
    attempts: num(row.attempts),
    lastError: nullableString(row.last_error),
    nextRunAt: num(row.next_run_at),
    leaseUntil: num(row.lease_until),
    createdAt: num(row.created_at),
    updatedAt: num(row.updated_at),
  };
}

function buildUpdate(
  patch: Record<string, unknown>,
  columns: Record<string, string>,
  startIndex: number,
): { sets: string[]; values: unknown[] } {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const column = columns[key];
    if (!column || value === undefined) continue;
    values.push(value);
    sets.push(`${column} = $${startIndex + values.length - 1}`);
  }
  return { sets, values };
}

export class PostgresStore implements Store {
  private readonly pool: pg.Pool;

  constructor(connectionString: string, options: { ssl?: boolean } = {}) {
    this.pool = new pg.Pool({
      connectionString,
      max: 10,
      ...(options.ssl ? { ssl: { rejectUnauthorized: false } } : {}),
    });
  }

  async init() {
    const client = await this.pool.connect();
    try {
      // Serialise concurrent instances starting at the same time.
      await client.query("SELECT pg_advisory_lock(7203498120)");
      await client.query(
        "CREATE TABLE IF NOT EXISTS schema_migrations (version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
      );
      const applied = await client.query("SELECT version FROM schema_migrations");
      const done = new Set(applied.rows.map((row) => Number(row.version)));
      for (const migration of MIGRATIONS) {
        if (done.has(migration.version)) continue;
        await client.query("BEGIN");
        try {
          await client.query(migration.sql);
          await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [migration.version]);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      }
    } finally {
      await client.query("SELECT pg_advisory_unlock(7203498120)").catch(() => undefined);
      client.release();
    }
  }

  async close() {
    await this.pool.end();
  }

  async createChallenge(challenge: Challenge) {
    await this.pool.query(
      "INSERT INTO challenges (id, evm_address, expires_at, used_at) VALUES ($1, $2, $3, $4)",
      [challenge.id, challenge.evmAddress, challenge.expiresAt, challenge.usedAt],
    );
  }

  async consumeChallenge(id: string, evmAddress: string, now: number) {
    const result = await this.pool.query(
      `UPDATE challenges SET used_at = $3
        WHERE id = $1 AND evm_address = $2 AND used_at IS NULL AND expires_at > $3
        RETURNING id, evm_address, expires_at, used_at`,
      [id, evmAddress.toLowerCase(), now],
    );
    const row = result.rows[0] as Row | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      evmAddress: String(row.evm_address),
      expiresAt: num(row.expires_at),
      usedAt: num(row.used_at),
    };
  }

  async getIdentity(evmAddress: string) {
    const result = await this.pool.query("SELECT * FROM identities WHERE evm_address = $1", [evmAddress.toLowerCase()]);
    const row = result.rows[0] as Row | undefined;
    return row ? toIdentity(row) : null;
  }

  async createIdentityIfAbsent(identity: Identity) {
    const key = identity.evmAddress.toLowerCase();
    await this.pool.query(
      `INSERT INTO identities
        (evm_address, starknet_address, public_key, encrypted_key, deployment_status,
         deployment_transaction_hash, viewing_key_status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (evm_address) DO NOTHING`,
      [
        key,
        identity.starknetAddress,
        identity.publicKey,
        identity.encryptedKey,
        identity.deploymentStatus,
        identity.deploymentTransactionHash,
        identity.viewingKeyStatus,
        identity.createdAt,
        identity.updatedAt,
      ],
    );
    const stored = await this.getIdentity(key);
    if (!stored) throw new Error("identity could not be stored");
    return stored;
  }

  async updateIdentity(evmAddress: string, patch: Partial<Omit<Identity, "evmAddress" | "createdAt">>) {
    const withTime = { ...patch, updatedAt: patch.updatedAt ?? Math.floor(Date.now() / 1000) };
    const { sets, values } = buildUpdate(withTime, IDENTITY_COLUMNS, 2);
    const result = await this.pool.query(
      `UPDATE identities SET ${sets.join(", ")} WHERE evm_address = $1 RETURNING *`,
      [evmAddress.toLowerCase(), ...values],
    );
    const row = result.rows[0] as Row | undefined;
    return row ? toIdentity(row) : null;
  }

  async createSession(session: Session) {
    await this.pool.query(
      "INSERT INTO sessions (token_hash, evm_address, expires_at) VALUES ($1, $2, $3)",
      [session.tokenHash, session.evmAddress, session.expiresAt],
    );
  }

  async getSession(tokenHash: string, now: number) {
    const result = await this.pool.query(
      "SELECT token_hash, evm_address, expires_at FROM sessions WHERE token_hash = $1 AND expires_at > $2",
      [tokenHash, now],
    );
    const row = result.rows[0] as Row | undefined;
    if (!row) return null;
    return { tokenHash: String(row.token_hash), evmAddress: String(row.evm_address), expiresAt: num(row.expires_at) };
  }

  async deleteSession(tokenHash: string) {
    await this.pool.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
  }

  async deleteExpired(now: number) {
    await this.pool.query("DELETE FROM sessions WHERE expires_at <= $1", [now]);
    await this.pool.query("DELETE FROM challenges WHERE expires_at <= $1", [now]);
  }

  async getCreditJob(operationId: string) {
    const result = await this.pool.query("SELECT * FROM credit_jobs WHERE operation_id = $1", [operationId.toLowerCase()]);
    const row = result.rows[0] as Row | undefined;
    return row ? toJob(row) : null;
  }

  async getCreditJobByTransaction(walletTransactionHash: string) {
    const result = await this.pool.query(
      "SELECT * FROM credit_jobs WHERE wallet_transaction_hash = $1",
      [walletTransactionHash.toLowerCase()],
    );
    const row = result.rows[0] as Row | undefined;
    return row ? toJob(row) : null;
  }

  async createCreditJob(job: CreditJob) {
    const key = job.operationId.toLowerCase();
    const inserted = await this.pool.query(
      `INSERT INTO credit_jobs
        (operation_id, evm_address, wallet_transaction_hash, confirmation_transaction_hash, status,
         attempts, last_error, next_run_at, lease_until, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [
        key,
        job.evmAddress,
        job.walletTransactionHash.toLowerCase(),
        job.confirmationTransactionHash,
        job.status,
        job.attempts,
        job.lastError,
        job.nextRunAt,
        job.leaseUntil,
        job.createdAt,
        job.updatedAt,
      ],
    );
    const row = inserted.rows[0] as Row | undefined;
    if (row) return { job: toJob(row), created: true };
    const existing = await this.getCreditJob(key);
    if (!existing) throw new Error("credit job conflicts with an existing transaction binding");
    return { job: existing, created: false };
  }

  async updateCreditJob(operationId: string, patch: Partial<Omit<CreditJob, "operationId" | "createdAt">>) {
    const withTime = { ...patch, updatedAt: patch.updatedAt ?? Math.floor(Date.now() / 1000) };
    const { sets, values } = buildUpdate(withTime, JOB_COLUMNS, 2);
    const result = await this.pool.query(
      `UPDATE credit_jobs SET ${sets.join(", ")} WHERE operation_id = $1 RETURNING *`,
      [operationId.toLowerCase(), ...values],
    );
    const row = result.rows[0] as Row | undefined;
    return row ? toJob(row) : null;
  }

  async claimDueCreditJobs(now: number, limit: number, leaseSeconds: number) {
    const result = await this.pool.query(
      `UPDATE credit_jobs SET lease_until = $1::bigint + $3::bigint
        WHERE operation_id IN (
          SELECT operation_id FROM credit_jobs
           WHERE status = ANY($4::text[]) AND next_run_at <= $1 AND lease_until <= $1
           ORDER BY next_run_at
           LIMIT $2
           FOR UPDATE SKIP LOCKED)
        RETURNING *`,
      [now, limit, leaseSeconds, ACTIVE_STATUSES],
    );
    return result.rows.map((row) => toJob(row as Row));
  }

  async getAssetRegistration(assetId: string) {
    const result = await this.pool.query("SELECT * FROM asset_registrations WHERE asset_id = $1", [assetId.toLowerCase()]);
    const row = result.rows[0] as Row | undefined;
    if (!row) return null;
    return {
      assetId: String(row.asset_id),
      poolId: String(row.pool_id),
      status: String(row.status) as AssetRegistrationRow["status"],
      transactionHash: nullableString(row.transaction_hash),
      message: String(row.message),
      attempts: num(row.attempts),
      updatedAt: num(row.updated_at),
    };
  }

  async upsertAssetRegistration(row: AssetRegistrationRow) {
    await this.pool.query(
      `INSERT INTO asset_registrations (asset_id, pool_id, status, transaction_hash, message, attempts, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (asset_id) DO UPDATE SET
         pool_id = EXCLUDED.pool_id, status = EXCLUDED.status, transaction_hash = EXCLUDED.transaction_hash,
         message = EXCLUDED.message, attempts = EXCLUDED.attempts, updated_at = EXCLUDED.updated_at`,
      [
        row.assetId.toLowerCase(),
        row.poolId.toLowerCase(),
        row.status,
        row.transactionHash,
        row.message,
        row.attempts,
        row.updatedAt,
      ],
    );
  }

  async upsertMarket(m: MarketRow) {
    await this.pool.query(
      `INSERT INTO markets (chain_id, pool_id, vault, token0, token1, symbol0, name0, decimals0, symbol1, name1, decimals1, creator,
         created_block, created_tx, reserve0, reserve1, total_shares, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
       ON CONFLICT (chain_id, pool_id) DO UPDATE SET
         vault = EXCLUDED.vault, symbol0 = EXCLUDED.symbol0, name0 = EXCLUDED.name0, decimals0 = EXCLUDED.decimals0,
         symbol1 = EXCLUDED.symbol1, name1 = EXCLUDED.name1, decimals1 = EXCLUDED.decimals1,
         reserve0 = EXCLUDED.reserve0, reserve1 = EXCLUDED.reserve1, total_shares = EXCLUDED.total_shares, updated_at = EXCLUDED.updated_at`,
      [m.chainId, m.poolId.toLowerCase(), m.vault, m.token0, m.token1, m.symbol0, m.name0, m.decimals0, m.symbol1, m.name1, m.decimals1,
        m.creator, m.createdBlock, m.createdTx, m.reserve0, m.reserve1, m.totalShares, m.createdAt, m.updatedAt],
    );
  }

  async listMarkets(chainId?: number): Promise<MarketRow[]> {
    const result = chainId === undefined
      ? await this.pool.query("SELECT * FROM markets ORDER BY created_at DESC")
      : await this.pool.query("SELECT * FROM markets WHERE chain_id = $1 ORDER BY created_at DESC", [chainId]);
    return (result.rows as Row[]).map((r) => ({
      chainId: num(r.chain_id), poolId: String(r.pool_id), vault: String(r.vault), token0: String(r.token0), token1: String(r.token1),
      symbol0: String(r.symbol0), name0: String(r.name0), decimals0: num(r.decimals0),
      symbol1: String(r.symbol1), name1: String(r.name1), decimals1: num(r.decimals1),
      creator: String(r.creator), createdBlock: num(r.created_block), createdTx: String(r.created_tx),
      reserve0: String(r.reserve0), reserve1: String(r.reserve1), totalShares: String(r.total_shares),
      createdAt: num(r.created_at), updatedAt: num(r.updated_at),
    }));
  }

  async getIndexCursor(key: string) {
    const result = await this.pool.query("SELECT block FROM index_cursors WHERE key = $1", [key]);
    const row = result.rows[0] as Row | undefined;
    return row ? num(row.block) : null;
  }

  async setIndexCursor(key: string, block: number) {
    await this.pool.query("INSERT INTO index_cursors (key, block) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET block = EXCLUDED.block", [key, block]);
  }
}
