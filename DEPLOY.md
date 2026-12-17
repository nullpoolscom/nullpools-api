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
   - `KEY_ENCRYPTION_KEY`: `openssl rand -hex 32`. Back it up. Losing it orphans
     stored account keys.
   - `ALLOWED_ORIGINS`: the public URL of the web app.
   - `HELIUS_API_KEY` for Solana (the only keyed RPC).
   - `VAULT_ADDRESS`, so the API can index pools from the vault. Optionally
     `VAULT_FROM_BLOCK_<chainId>` to start indexing at the deployment block.
   - After contract deployment: router, registry, factory, vault, OApp, account
     class hash and service account.
3. Run `pnpm migrate`, then start the service.
4. Point the web app at it: set `API_PROXY_TARGET` to this service's URL (see
   `nullpools-web/DEPLOY.md`). The web server proxies `/api/*` here, so the
   browser stays same-origin.
5. Leave `CREDIT_PROCESSING_ENABLED=false` until the cross-chain flow is verified.

The service keeps a rate limiter in process memory. Run a single instance, or put
a shared limiter in front of it if you scale out.
