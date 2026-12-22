# Deploying nullpools-api

The API is a Node 22 process with a PostgreSQL database. Any host that can run
a Node process or a container works: a VPS, a container platform or a managed
app host.

## Where to deploy

- **A VPS or your own server.** Run the start command under a process manager
  (systemd or pm2) and put a reverse proxy such as Caddy or nginx in front of it
  for TLS.
- **A container platform.** Build an image that installs with pnpm and starts
  with the start command below. Pass the variables as environment variables.
- **A managed app host.** Connect this repo, use the commands from the table
  below, and let the host provide `PORT`.

## Commands

| Step | Command |
| --- | --- |
| Install | `pnpm install --frozen-lockfile` |
| Migrate (before each start) | `pnpm migrate` |
| Start | `pnpm start` |
| Health check | `GET /healthz` |

## Setup

1. Create a PostgreSQL database and set `DATABASE_URL` to its connection string.
2. Copy `.env.example` to your host's variables and fill them in:
   - `ALLOWED_ORIGINS`: the public URL of the web app.
   - `VAULT_ADDRESS`: `0xC33f5be802489609fFeeB08A7d983303e3700000`, so the API can
     index pools from the vault. Optionally `VAULT_FROM_BLOCK_<chainId>` to start
     indexing at the deployment block.
   - Optional: `SIMPLESWAP_API_KEY` for the private route, `ZEROX_API_KEY` for 0x
     quotes, and `LEDGER_ADDRESS` with `STARKNET_SERVICE_ACCOUNT_*` to mirror orders
     onto the Starknet ledger.
3. Run `pnpm migrate`, then start the service.
4. Point the web app at it: set `API_PROXY_TARGET` to this service's URL (see
   `nullpools-web/DEPLOY.md`). The web server proxies `/api/*` here, so the
   browser stays same-origin.

The service keeps a rate limiter in process memory. Run a single instance, or put
a shared limiter in front of it if you scale out.

## Orders and the ledger

Orders are kept in Postgres (migration 3), so restarts keep them. When `LEDGER_ADDRESS` is set, the API reads `OrderSubmitted` and `OrderCancelled` events from Starknet every 15 seconds through `STARKNET_RPC_URL` and stores the last block it read; on a fresh database the first read goes back `LEDGER_LOOKBACK_BLOCKS` blocks. Set `LEDGER_INDEX=false` to turn the reader off. An order is marked executed when the vault reports its nonce as used (one read-only call per open order every 20 seconds, on the chain's public RPC or `RPC_URL_<chainId>`); executed and cancelled orders stay listed for a week.
