# nullpools-api

Backend for Nullpools: the `/api/*` service that `nullpools-web` calls.
Node 22, Hono, viem, starknet.js, Postgres. The contract is `openapi/openapi.yaml` in `api-client`.

## What it does

| Route | Purpose |
| --- | --- |
| `GET /healthz` | Liveness (also served under `/api`). |
| `POST /robinhood-rpc`, `/starknet-rpc` | Read-only RPC proxy with method allowlists, chain-id check (4663 / SN_MAIN), origin check and rate limits. |
| `POST /kyber/quote`, `/zero-x/quote` | Swap quotes for Robinhood Chain. |
| `POST /solana/quote` | Solana quote. Raydium only; Meteora and Orca answer 503 for now. |
| `POST /orders`, `GET /orders`, `GET /orders/{id}`, `POST /orders/{id}/tx` | The relayer feed: accepts signed orders, lists open ones, records the transaction that executed one. Accepted orders are also mirrored to the Starknet ledger when a service wallet is configured. |
| `GET /markets`, `POST /markets/report` | Pools indexed from the vault across chains. Pool sizes are not returned. |
| `POST /relayers/heartbeat`, `GET /relayers` | Signed heartbeats from relayer bots, and the list of ones online. |
| `/swap-route/*` | Private route for deposits and withdrawals through a third-party exchange, using one-time wallets. |
| `GET/POST /pools/{poolId}/asset-registrations` | Verified cross-chain asset registration (creator signature checked). |
| `/privacy-accounts/*` | EIP-712 login, encrypted Starknet account per wallet, settlement reads, STRK20 credit queue. |

## RPC policy

Every chain uses a **public** RPC, except Solana which uses Helius (`HELIUS_API_KEY`).
Defaults are `https://rpc.mainnet.chain.robinhood.com` and `https://starknet-rpc.publicnode.com`; public endpoints are rate limited, so swap `ROBINHOOD_RPC_URL` / `STARKNET_RPC_URL` for another public endpoint if you hit limits.

## Run

```sh
pnpm install
cp .env.example .env   # fill in values
pnpm migrate           # needs DATABASE_URL
pnpm start
pnpm test              # set TEST_DATABASE_URL to also run the Postgres test
```

See [DEPLOY.md](DEPLOY.md) for deployment.

## Security notes

- Account private keys are AES-256-GCM encrypted with `KEY_ENCRYPTION_KEY` and never returned. Sessions are HttpOnly cookies; only a SHA-256 hash is stored.
- Cookie endpoints require a trusted `Origin` (CSRF). Set `ALLOWED_ORIGINS` to the web app URL.
- Credit processing (`CREDIT_PROCESSING_ENABLED`) is **off by default**. The Deposit-event check is heuristic (matches pool, token and amount) and the flow has not been exercised against mainnet; keep it off until you have verified it on a test deployment.
- The STRK20 viewing key is not registered by this service (`viewingKeyStatus` stays `unregistered`).
