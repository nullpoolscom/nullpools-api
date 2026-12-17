import { z } from "zod";

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a 20-byte hex address");
const felt = z.string().regex(/^0x[0-9a-fA-F]{1,64}$/, "must be a 0x-prefixed felt");
const flag = z
  .enum(["true", "false", "1", "0"])
  .transform((value) => value === "true" || value === "1");
const secretKey = z
  .string()
  .regex(/^(0x)?[0-9a-fA-F]{64}$/, "must be 32 bytes of hex")
  .transform((value) => value.replace(/^0x/, "").toLowerCase());

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  // Comma-separated browser origins allowed to call credentialed endpoints.
  ALLOWED_ORIGINS: z.string().default(""),
  // Read X-Forwarded-For for client IPs (set false when not behind a proxy).
  TRUST_PROXY: flag.default("true"),

  // Public RPC endpoints by default. Override with another public endpoint if rate limited.
  ROBINHOOD_RPC_URL: z.string().url().default("https://rpc.mainnet.chain.robinhood.com"),
  STARKNET_RPC_URL: z.string().url().default("https://starknet-rpc.publicnode.com"),
  // Solana is the only network that uses a keyed provider (Helius).
  HELIUS_API_KEY: z.string().min(1).optional(),

  DATABASE_URL: z.string().min(1).optional(),
  ALLOW_MEMORY_STORE: flag.default("false"),

  KEY_ENCRYPTION_KEY: secretKey.optional(),
  SESSION_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3_600),
  CHALLENGE_TTL_SECONDS: z.coerce.number().int().min(30).max(900).default(300),

  RPC_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  QUOTE_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(30),
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(20),

  // Third-party exchange used by the "private route" (breaks the on-chain link between wallets).
  SIMPLESWAP_API_URL: z.string().url().default("https://api.simpleswap.io"),
  SIMPLESWAP_API_KEY: z.string().min(1).optional(),


  KYBER_API_URL: z.string().url().default("https://aggregator-api.kyberswap.com"),
  /** Optional override of the KyberSwap slug for Robinhood Chain. The built-in value is `robinhood`. */
  KYBER_CHAIN_SLUG: z.string().min(1).optional(),
  KYBER_CLIENT_ID: z.string().min(1).default("nullpools"),
  ZEROX_API_URL: z.string().url().default("https://api.0x.org"),
  ZEROX_API_KEY: z.string().min(1).optional(),
  ZEROX_ALLOWANCE_HOLDER: address.default("0x0000000000001fF3684f28c67538d4D072C22734"),
  RAYDIUM_API_URL: z.string().url().default("https://transaction-v1.raydium.io"),

  NULLPOOLS_ROUTER: address.optional(),
  NULLPOOLS_MARKET_REGISTRY: address.optional(),
  NULLPOOLS_FACTORY: address.optional(),
  NULLPOOLS_CROSS_CHAIN_VAULT: address.optional(),
  /** Shared ownerless vault address (same on every chain via CREATE2). Unset accepts any vault. */
  VAULT_ADDRESS: address.optional(),
  /** Keep every market of the vault in the database (needs VAULT_ADDRESS). Set to false to turn the indexer off. */
  MARKET_INDEX: flag.default("true"),
  ORDER_CHAIN_IDS: z.string().default("4663,1,999,99901,56,8453,137"),

  /** Starknet ledger the API mirrors accepted orders onto (needs the service account below). */
  LEDGER_ADDRESS: felt.optional(),
  LEDGER_MIRROR_PER_HOUR: z.coerce.number().int().min(1).default(120),
  LEDGER_MIRROR_PER_ACCOUNT_PER_HOUR: z.coerce.number().int().min(1).default(6),
  STARKNET_OAPP_ADDRESS: felt.optional(),
  STARKNET_ACCOUNT_CLASS_HASH: felt.optional(),
  STARKNET_SERVICE_ACCOUNT_ADDRESS: felt.optional(),
  STARKNET_SERVICE_ACCOUNT_PRIVATE_KEY: felt.optional(),

  CREDIT_PROCESSING_ENABLED: flag.default("false"),
  CREDIT_POLL_INTERVAL_SECONDS: z.coerce.number().int().min(1).default(15),
  CREDIT_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(20),
  STRK20_DEPOSIT_EVENT_NAME: z.string().min(1).default("Deposit"),
});

export type Config = Omit<z.infer<typeof schema>, "ALLOWED_ORIGINS"> & {
  ALLOWED_ORIGINS: string[];
};

export const ROBINHOOD_CHAIN_ID = 4663;
export const STARKNET_MAINNET_CHAIN_ID = "0x534e5f4d41494e";

/** Blank variables (as left in a template) are treated as unset. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && value.trim() !== "") cleaned[key] = value.trim();
  }
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid configuration: ${details}`);
  }
  const data = parsed.data;
  const origins = data.ALLOWED_ORIGINS.split(",")
    .map((origin) => origin.trim().replace(/\/$/, ""))
    .filter(Boolean);

  if (data.NODE_ENV === "production" && !data.DATABASE_URL && !data.ALLOW_MEMORY_STORE) {
    throw new Error(
      "Invalid configuration: DATABASE_URL is required in production (or set ALLOW_MEMORY_STORE=true for a throwaway deployment).",
    );
  }
  if (
    (data.STARKNET_SERVICE_ACCOUNT_ADDRESS === undefined)
    !== (data.STARKNET_SERVICE_ACCOUNT_PRIVATE_KEY === undefined)
  ) {
    throw new Error(
      "Invalid configuration: STARKNET_SERVICE_ACCOUNT_ADDRESS and STARKNET_SERVICE_ACCOUNT_PRIVATE_KEY must be set together.",
    );
  }
  return { ...data, ALLOWED_ORIGINS: origins };
}
