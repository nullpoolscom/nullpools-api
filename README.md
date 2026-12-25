# nullpools-api

Backend for Nullpools: the `/api/*` service that `nullpools-web` calls.
Node 22, Hono, viem, starknet.js, Postgres. The contract is `openapi/openapi.yaml` in `api-client`. It describes every route in the table below, and `/openapi.yaml` on the website serves a copy.

Nullpools is post-quantum first. The account is an off-chain ML-DSA (FIPS 204) key made from 24 recovery words and kept encrypted in the browser. **This service never sees it**: it holds no accounts, no sessions and no keys, and it moves no funds. It carries public data and proxies third-party calls.

## What it does

| Route | Purpose |
| --- | --- |
| `GET /healthz` | Liveness (also served under `/api`). |
| `POST /robinhood-rpc`, `/starknet-rpc` | Read-only RPC proxy with method allowlists, chain-id check (4663 / SN_MAIN), origin check and rate limits. |
| `POST /kyber/quote`, `/zero-x/quote` | Swap quotes from the KyberSwap and 0x (Matcha) aggregators. |
| `POST /orders`, `GET /orders` (`chainId` optional, every chain when left out; `status=open\|executed\|cancelled\|all`), `GET /orders/{id}`, `POST /orders/{id}/tx` | The relayer feed: accepts signed orders, lists open ones, records the transaction that executed one. Orders are stored in Postgres, so a restart loses none. The API also reads the Starknet ledger itself and adds what it finds, so browsers and relayers do not each call a Starknet node. A background check marks an order executed once its vault has used the nonce, and executed or cancelled orders stay listed for a week. Accepted orders are also mirrored to the Starknet ledger when a service wallet is configured (`GET /orders-mirror`). |
| `GET /markets`, `POST /markets/report` | Pools indexed from the vault across chains. Pool sizes are not returned. |
| `GET /stats` | The numbers on the landing page: TVL in USD, pools, orders in the feed, orders relayed, orders posted to the ledger. A timer refreshes them every few minutes into the database (pool reserves are re-read, prices come from DexScreener, running order totals are kept in a `kv` table). A request only reads the last snapshot, so no visitor triggers a chain or price call. A token without a trusted price (a pair with at least $5,000 of liquidity) counts as zero. |
| `POST /relayers/heartbeat`, `GET /relayers` | Signed heartbeats from relayer bots, and the list of ones online. |
| `/swap-route/*` | Private route: proxy to a third-party exchange for deposits and withdrawals that arrive from one-time wallets. The exchange key stays on the server. |

## Two ways to fund an account

- **Direct deposit.** The user's wallet calls the vault. The API is not involved, and the `Deposited` event links the wallet to the account on-chain.
- **Private route.** Funds go through an exchange route and arrive from a one-time wallet, so nothing on-chain links the account to the wallet. This is what `/swap-route/*` serves.

## RPC policy

Every chain uses a **public** RPC. Defaults are `https://rpc.mainnet.chain.robinhood.com` and `https://starknet-rpc.publicnode.com`; public endpoints are rate limited, so swap `ROBINHOOD_RPC_URL` / `STARKNET_RPC_URL` (or `RPC_URL_<chainId>` for another chain) for a different public endpoint if you hit limits.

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

- The API has no custody and no user accounts. Orders are public, short-lived and signed with ML-DSA; the vault checks every signature again before it moves anything.
- Quote, RPC and feed routes check the request origin and are rate limited. Set `ALLOWED_ORIGINS` to the web app URL.
- Relayer heartbeats are signed with the relayer's key and prove only that the process holds it, not that the wallet has gas.
- The private route sends request data to a third-party exchange. Nothing about a route is stored or logged here.
- The Starknet ledger mirror wallet (`STARKNET_SERVICE_ACCOUNT_*`) should be a dedicated account holding only a little STRK. Mirroring is limited per hour (`LEDGER_MIRROR_PER_HOUR`, `LEDGER_MIRROR_PER_ACCOUNT_PER_HOUR`).
