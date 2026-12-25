import pg from "pg";
import { MIGRATIONS } from "./schema";
import type { MarketRow, OrderRow, Store } from "./types";

type Row = Record<string, unknown>;

const num = (value: unknown) => Number(value);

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

  async saveOrder(o: OrderRow) {
    await this.pool.query(
      `INSERT INTO orders (id, chain_id, vault, account, nonce, deadline, status, settled_at, created_at, record)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, settled_at = EXCLUDED.settled_at, record = EXCLUDED.record`,
      [o.id, o.chainId, o.vault, o.account, o.nonce, o.deadline, o.status, o.settledAt, o.createdAt, JSON.stringify(o.record)],
    );
  }

  async loadOrders(minDeadline: number): Promise<OrderRow[]> {
    const result = await this.pool.query("SELECT * FROM orders WHERE deadline >= $1 ORDER BY created_at", [minDeadline]);
    return (result.rows as Row[]).map((r) => ({
      id: String(r.id), chainId: num(r.chain_id), vault: String(r.vault), account: String(r.account), nonce: String(r.nonce),
      deadline: num(r.deadline), status: String(r.status), settledAt: r.settled_at === null ? null : num(r.settled_at),
      createdAt: num(r.created_at), record: r.record,
    }));
  }

  async deleteOrdersBefore(deadline: number) {
    await this.pool.query("DELETE FROM orders WHERE deadline < $1", [deadline]);
  }

  async getKv(key: string) {
    const result = await this.pool.query("SELECT value FROM kv WHERE key = $1", [key]);
    const row = result.rows[0] as Row | undefined;
    return row ? String(row.value) : null;
  }

  async setKv(key: string, value: string) {
    await this.pool.query(
      "INSERT INTO kv (key, value, updated_at) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at",
      [key, value, Math.floor(Date.now() / 1000)],
    );
  }

  async addKv(key: string, n: number) {
    const result = await this.pool.query(
      `INSERT INTO kv (key, value, updated_at) VALUES ($1,$2,$3)
       ON CONFLICT (key) DO UPDATE SET value = ((kv.value)::bigint + $4)::text, updated_at = EXCLUDED.updated_at
       RETURNING value`,
      [key, String(n), Math.floor(Date.now() / 1000), n],
    );
    return Number((result.rows[0] as Row).value);
  }
}
