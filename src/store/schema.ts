/** Ordered, append-only migrations. Never edit a migration that has shipped. */
export const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE challenges (
        id          text PRIMARY KEY,
        evm_address text NOT NULL,
        expires_at  bigint NOT NULL,
        used_at     bigint
      );
      CREATE INDEX challenges_expires_idx ON challenges (expires_at);

      CREATE TABLE identities (
        evm_address                  text PRIMARY KEY,
        starknet_address             text NOT NULL UNIQUE,
        public_key                   text NOT NULL,
        encrypted_key                text NOT NULL,
        deployment_status            text NOT NULL,
        deployment_transaction_hash  text,
        viewing_key_status           text NOT NULL,
        created_at                   bigint NOT NULL,
        updated_at                   bigint NOT NULL
      );

      CREATE TABLE sessions (
        token_hash  text PRIMARY KEY,
        evm_address text NOT NULL,
        expires_at  bigint NOT NULL
      );
      CREATE INDEX sessions_expires_idx ON sessions (expires_at);

      CREATE TABLE credit_jobs (
        operation_id                  text PRIMARY KEY,
        evm_address                   text NOT NULL,
        wallet_transaction_hash       text NOT NULL UNIQUE,
        confirmation_transaction_hash text,
        status                        text NOT NULL,
        attempts                      integer NOT NULL DEFAULT 0,
        last_error                    text,
        next_run_at                   bigint NOT NULL,
        lease_until                   bigint NOT NULL DEFAULT 0,
        created_at                    bigint NOT NULL,
        updated_at                    bigint NOT NULL
      );
      CREATE INDEX credit_jobs_due_idx ON credit_jobs (status, next_run_at);

      CREATE TABLE asset_registrations (
        asset_id         text PRIMARY KEY,
        pool_id          text NOT NULL,
        status           text NOT NULL,
        transaction_hash text,
        message          text NOT NULL,
        attempts         integer NOT NULL DEFAULT 0,
        updated_at       bigint NOT NULL
      );
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE markets (
        chain_id      integer NOT NULL,
        pool_id       text NOT NULL,
        vault         text NOT NULL,
        token0        text NOT NULL,
        token1        text NOT NULL,
        symbol0       text NOT NULL,
        name0         text NOT NULL,
        decimals0     integer NOT NULL,
        symbol1       text NOT NULL,
        name1         text NOT NULL,
        decimals1     integer NOT NULL,
        creator       text NOT NULL,
        created_block bigint NOT NULL,
        created_tx    text NOT NULL,
        reserve0      text NOT NULL,
        reserve1      text NOT NULL,
        total_shares  text NOT NULL,
        created_at    bigint NOT NULL,
        updated_at    bigint NOT NULL,
        PRIMARY KEY (chain_id, pool_id)
      );
      CREATE INDEX markets_chain_idx ON markets (chain_id);

      CREATE TABLE index_cursors (
        key   text PRIMARY KEY,
        block bigint NOT NULL
      );
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE orders (
        id         text PRIMARY KEY,
        chain_id   integer NOT NULL,
        vault      text NOT NULL,
        account    text NOT NULL,
        nonce      text NOT NULL,
        deadline   bigint NOT NULL,
        status     text NOT NULL,
        settled_at bigint,
        created_at bigint NOT NULL,
        record     jsonb NOT NULL
      );
      CREATE INDEX orders_chain_idx ON orders (chain_id, status);
      CREATE INDEX orders_deadline_idx ON orders (deadline);
    `,
  },
  {
    version: 4,
    sql: `
      CREATE TABLE kv (
        key        text PRIMARY KEY,
        value      text NOT NULL,
        updated_at bigint NOT NULL
      );
    `,
  },
];
