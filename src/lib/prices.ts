import chainRegistry from "./chains.json";

/**
 * USD prices from the public DexScreener API, read on the server for the landing-page stats.
 * Same rule as the app: a price only counts when the pair behind it holds at least MIN_PRICE_LIQUIDITY_USD.
 */
export const MIN_PRICE_LIQUIDITY_USD = 5_000;

const API = "https://api.dexscreener.com";
const NATIVE = "0x0000000000000000000000000000000000000000";
const BATCH = 30;

/** DexScreener chain slugs that differ from our chain keys. */
const SLUG: Record<string, string> = { bnb: "bsc" };

/** Wrapped native token per chain id, used to price the native coin. OP Stack chains share the predeploy address. */
const OP_WETH = '0x4200000000000000000000000000000000000006';
const WRAPPED_NATIVE: Record<number, string> = {
  1: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  10: OP_WETH, 8453: OP_WETH, 34443: OP_WETH, 7777777: OP_WETH, 57073: OP_WETH, 130: OP_WETH, 480: OP_WETH, 1868: OP_WETH, 1135: OP_WETH,
  42161: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1',
  56: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
  137: '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270',
  43114: '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7',
  59144: '0xe5D7C2a44FfDDf6b295A15c148167daaAf5Cf34f',
  534352: '0x5300000000000000000000000000000000000004',
  81457: '0x4300000000000000000000000000000000000004',
  // Confirmed against chain docs, Chainlink CCIP's directory, a block explorer, or two or more market data sites.
  4663: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', // WETH, Robinhood Chain docs
  4326: OP_WETH, // WETH, MegaETH docs
  143: '0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A', // WMON
  146: '0x039e2fB66102314Ce7b64Ce5Ce3E5183bc94aD38', // wS, verified on sonicscan
  999: '0x5555555555555555555555555555555555555555', // WHYPE
  99901: '0xbA876237B0F021A6c6D852d6c26E107997cC5E81', // WHYPE on Elysium, priced by DexScreener on elysium directly
  80094: '0x6969696969696969696969696969696969696969', // WBERA, Chainlink CCIP directory
  9745: '0x6100E367285b01F48D07953803A2d8dCA5D19873', // WXPL, Chainlink CCIP directory
  5000: '0x78c1b0C915c4FAA5FffA6CAbf0219DA63d7f4cb8', // WMNT
  1329: '0xE30feDd158A2e3b13e9badaeABaFc5516e95e8C7', // WSEI, Sei docs
  1116: '0x40375C92d9FAf44d2f9db9Bd9ba41a3317a2404f', // WCORE
  167000: '0xA51894664A773981C6C112C43ce576f315d5b1B6', // WETH on Taiko
  100: '0xe91D153E0b41518A2Ce8Dd3D7944Fa863463a97d', // WXDAI, Gnosis Chain docs
  1284: '0xAcc15dC74880C9944775448304B263D191c6077F', // WGLMR, Moonbeam docs
  1285: '0x98878B06940aE243284CA214f92Bb71a2b032B8A', // WMOVR, Moonbeam docs
  169: '0x0Dc808adcE2099A9F62AA87D9670745AbA741746', // WETH on Manta Pacific
  252: '0xFC00000000000000000000000000000000000006', // wfrxETH on Fraxtal, fraxscan
  204: OP_WETH, // WBNB on opBNB, BNB Chain docs
  747474: '0xEE7D8BCFb72bC1880D0Cf19822eB0A2e6577aB62', // WETH on Katana; Chainlink CCIP shows only the first and last four characters
  25: '0x5C7F8A570d578ED84E63fdFA7b1eE72dEae1AE23', // WCRO
  1313161554: '0xC9BdeEd33CD01541e1eeD10f90519d2C06Fe3feB', // WETH on Aurora
  14: '0x1D80c49BbBCd1C0911346656B529DF9E5c2F783d', // WFLR
  33139: '0x48b62137EdfA95a428D35C09E44256a739F6B557', // WAPE, priced on DexScreener
  42220: '0x471EcE3750Da237f93B8E339c536989b8978a438', // CELO as an ERC-20, Celo docs (CELO has no separate wrapped token)
};

export function dexSlug(chainId: number): string | null {
  const c = (chainRegistry as { id: string; chainId: number }[]).find((x) => x.chainId === chainId);
  return c ? (SLUG[c.id] ?? c.id) : null;
}

/** The address to look up for a token: itself, or the wrapped coin for the native one. */
export function priceAddress(chainId: number, token: string): string | null {
  return token.toLowerCase() === NATIVE ? (WRAPPED_NATIVE[chainId] ?? null) : token;
}

interface RawPair {
  baseToken?: { address?: string };
  quoteToken?: { address?: string };
  priceUsd?: string | null;
  priceNative?: string | null;
  liquidity?: { usd?: number | null } | null;
}
const num = (v: unknown): number => { const n = typeof v === "string" || typeof v === "number" ? Number(v) : NaN; return Number.isFinite(n) ? n : NaN; };

/** Reduces the pairs DexScreener returns for one token to a price from its most liquid trusted pair, or null. */
export function priceFromPairs(pairs: readonly RawPair[], token: string): number | null {
  const t = token.toLowerCase();
  const rows = pairs.map((p) => {
    const liq = num(p.liquidity?.usd);
    let price = NaN;
    if (p.baseToken?.address?.toLowerCase() === t) price = num(p.priceUsd);
    else if (p.quoteToken?.address?.toLowerCase() === t) { const u = num(p.priceUsd), n = num(p.priceNative); if (u > 0 && n > 0) price = u / n; }
    return { liq: Number.isFinite(liq) ? liq : 0, price };
  }).filter((r) => r.price > 0 && r.liq >= MIN_PRICE_LIQUIDITY_USD).sort((a, b) => b.liq - a.liq);
  return rows[0]?.price ?? null;
}

/** USD prices for token addresses on one chain, keyed by lowercase address. Tokens without a trusted price are left out. A failed call throws. */
export async function fetchUsdPrices(fetcher: typeof fetch, chainId: number, addresses: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const slug = dexSlug(chainId);
  const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
  if (!slug) return out;
  for (let i = 0; i < unique.length; i += BATCH) {
    const chunk = unique.slice(i, i + BATCH);
    const res = await fetcher(`${API}/tokens/v1/${encodeURIComponent(slug)}/${chunk.join(",")}`, { signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`DexScreener answered ${res.status}`);
    const body = (await res.json()) as unknown;
    const pairs = Array.isArray(body) ? (body as RawPair[]) : [];
    for (const a of chunk) { const p = priceFromPairs(pairs, a); if (p !== null) out.set(a, p); }
  }
  return out;
}
