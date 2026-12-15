# Deploying nullpools-api on Railway

1. Create a Railway project and add the **PostgreSQL** plugin.
2. Add a service from this GitHub repo. `railway.json` sets the pre-deploy migration (`pnpm migrate`), start command and `/healthz` check.
3. Set variables (see `.env.example`):
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`
   - `KEY_ENCRYPTION_KEY` = `openssl rand -hex 32` (back it up; losing it orphans stored account keys)
   - `ALLOWED_ORIGINS` = the public URL of the web service
   - `HELIUS_API_KEY` for Solana (the only keyed RPC)
   - After contract deployment: router, registry, factory, vault, OApp, account class hash, service account.
4. Generate a domain, then point the web service at it: `API_PROXY_TARGET=https://<api-domain>` (see `nullpools-web/DEPLOY.md`). The web preview server proxies `/api/*` here, so the browser stays same-origin.
5. Leave `CREDIT_PROCESSING_ENABLED=false` until the cross-chain flow is verified.

The service keeps a rate limiter in process memory; run a single instance, or put a shared limiter in front if you scale out.
