/**
 * Oracle Module — Fetches real asset prices from Alpha Vantage API.
 *
 * This is the same data source used by the on-chain TSLAOracleManager
 * and AAPLOracleManager contracts (Chainlink Functions → Alpha Vantage).
 *
 * For the off-chain Yellow engine we skip the on-chain hop and call the
 * API directly. This gives us the same price the contracts would see.
 *
 * Price format:
 *   - Alpha Vantage returns price as a float string (e.g. "253.47")
 *   - On-chain oracles store price × 100 (e.g. 25347) then ChainlinkManager
 *     scales to 1e18 via `lastPrice * 1e16`.
 *   - We do the same: price × 1e18 for internal use (18-decimal fixed point).
 */

import { Asset, ASSET_NAMES } from "../types.js";

// ================================================================
// CONFIG
// ================================================================

const ALPHA_VANTAGE_API_KEY = process.env.ALPHA_VANTAGE_API_KEY || "VQCHMJ6090ZBZRLX";

/** How often to refresh prices, in ms. Default: 60 seconds. */
const PRICE_REFRESH_INTERVAL_MS = Number(process.env.PRICE_REFRESH_MS) || 60_000;

/** Map from our Asset enum to Alpha Vantage ticker symbols */
const ASSET_SYMBOLS: Partial<Record<Asset, string>> = {
  [Asset.TSLA]: "TSLA",
  [Asset.AAPL]: "AAPL",
};

/**
 * For crypto assets (ETH, BTC) we use the CURRENCY_EXCHANGE_RATE endpoint.
 * Map from Asset to the crypto symbol Alpha Vantage expects.
 */
const CRYPTO_SYMBOLS: Partial<Record<Asset, string>> = {
  [Asset.ETH]: "ETH",
  [Asset.BTC]: "BTC",
};

// ================================================================
// STATE
// ================================================================

/** Current prices in 1e18 scale (same as PerpEngine.sol) */
const prices: Record<Asset, bigint> = {
  [Asset.TSLA]: BigInt(250 * 1e18),   // fallback
  [Asset.AAPL]: BigInt(180 * 1e18),   // fallback
  [Asset.ETH]:  BigInt(3500 * 1e18),  // fallback
  [Asset.BTC]:  BigInt(95000 * 1e18), // fallback
};

/** Last successful fetch timestamp per asset */
const lastFetch: Record<Asset, number> = {
  [Asset.TSLA]: 0,
  [Asset.AAPL]: 0,
  [Asset.ETH]: 0,
  [Asset.BTC]: 0,
};

let refreshTimer: NodeJS.Timeout | null = null;
let initialized = false;

// ================================================================
// PRICE FETCHING
// ================================================================

/**
 * Fetch stock price from Alpha Vantage GLOBAL_QUOTE.
 * Same endpoint the on-chain oracle contracts use.
 */
async function fetchStockPrice(symbol: string): Promise<number | null> {
  try {
    const url = `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${symbol}&apikey=${ALPHA_VANTAGE_API_KEY}`;
    const res = await fetch(url);
    const data = await res.json();

    const quote = data["Global Quote"];
    if (!quote || !quote["05. price"]) {
      //console.warn(`⚠️ Oracle: No price data for ${symbol}`, data?.Note || data?.Information || "");
      return null;
    }

    const price = parseFloat(quote["05. price"]);
    if (isNaN(price) || price <= 0) {
      //console.warn(`⚠️ Oracle: Invalid price for ${symbol}: ${quote["05. price"]}`);
      return null;
    }

    return price;
  } catch (e: any) {
    console.error(`❌ Oracle: Failed to fetch ${symbol}:`, e.message);
    return null;
  }
}

/**
 * Fetch crypto price from Alpha Vantage CURRENCY_EXCHANGE_RATE.
 */
async function fetchCryptoPrice(symbol: string): Promise<number | null> {
  try {
    const url = `https://www.alphavantage.co/query?function=CURRENCY_EXCHANGE_RATE&from_currency=${symbol}&to_currency=USD&apikey=${ALPHA_VANTAGE_API_KEY}`;
    const res = await fetch(url);
    const data = await res.json();

    const rate = data["Realtime Currency Exchange Rate"];
    if (!rate || !rate["5. Exchange Rate"]) {
      //Oracle: No crypto price for ${symbol}`, data?.Note || data?.Information || "");
      return null;
    }

    const price = parseFloat(rate["5. Exchange Rate"]);
    if (isNaN(price) || price <= 0) {
      //console.warn(`⚠️ Oracle: Invalid crypto price for ${symbol}: ${rate["5. Exchange Rate"]}`);
      return null;
    }

    return price;
  } catch (e: any) {
    console.error(`❌ Oracle: Failed to fetch crypto ${symbol}:`, e.message);
    return null;
  }
}

/**
 * Fetch price for an asset and update the internal cache.
 * Converts the float price to 1e18 bigint (matching PerpEngine.sol).
 */
async function refreshAssetPrice(asset: Asset): Promise<boolean> {
  const stockSymbol = ASSET_SYMBOLS[asset];
  const cryptoSymbol = CRYPTO_SYMBOLS[asset];

  let priceUsd: number | null = null;

  if (stockSymbol) {
    priceUsd = await fetchStockPrice(stockSymbol);
  } else if (cryptoSymbol) {
    priceUsd = await fetchCryptoPrice(cryptoSymbol);
  } else {
    return false; // Unknown asset
  }

  if (priceUsd === null) return false;

  // Convert to 1e18 scale: price * 1e18
  // Use string manipulation to avoid floating point precision loss
  // e.g. 253.47 → 253470000000000000000 (253.47 × 1e18)
  const priceCents = Math.round(priceUsd * 100); // same as on-chain: price × 100
  const price18 = BigInt(priceCents) * BigInt(1e16); // × 1e16 = total 1e18 (same as ChainlinkManager)

  const oldPrice = prices[asset];
  prices[asset] = price18;
  lastFetch[asset] = Date.now();

  if (oldPrice !== price18) {
    console.log(`📡 Oracle: ${ASSET_NAMES[asset]} $${priceUsd.toFixed(2)} → ${price18.toString()} (1e18)`);
  }

  return true;
}

/**
 * Refresh all asset prices. Called periodically.
 *
 * Note: Alpha Vantage free tier allows 25 requests/day (or 5/min on premium).
 * We stagger requests to avoid rate limits.
 */
async function refreshAllPrices(): Promise<void> {
  const assets = [Asset.TSLA, Asset.AAPL, Asset.ETH, Asset.BTC];

  for (const asset of assets) {
    await refreshAssetPrice(asset);
    // Small delay between requests to avoid rate limiting
    await new Promise(r => setTimeout(r, 1500));
  }
}

// ================================================================
// PUBLIC API
// ================================================================

/**
 * Get the current price for an asset (1e18 scale).
 */
export function getOraclePrice(asset: Asset): bigint {
  return prices[asset];
}

/**
 * Get all current prices.
 */
export function getAllOraclePrices(): Record<Asset, { price: bigint; lastFetch: number }> {
  return {
    [Asset.TSLA]: { price: prices[Asset.TSLA], lastFetch: lastFetch[Asset.TSLA] },
    [Asset.AAPL]: { price: prices[Asset.AAPL], lastFetch: lastFetch[Asset.AAPL] },
    [Asset.ETH]:  { price: prices[Asset.ETH],  lastFetch: lastFetch[Asset.ETH] },
    [Asset.BTC]:  { price: prices[Asset.BTC],  lastFetch: lastFetch[Asset.BTC] },
  };
}

/**
 * Manually set a price (useful for testing or override).
 */
export function setOraclePrice(asset: Asset, price: bigint): void {
  prices[asset] = price;
  lastFetch[asset] = Date.now();
  console.log(`📡 Oracle: ${ASSET_NAMES[asset]} manually set to ${price.toString()}`);
}

/**
 * Initialize the oracle — fetch prices immediately, then start auto-refresh.
 */
export async function initOracle(): Promise<void> {
  if (initialized) return;
  initialized = true;

  console.log("📡 Oracle: Initializing — fetching real prices from Alpha Vantage...");
  await refreshAllPrices();

  // Start periodic refresh
  refreshTimer = setInterval(async () => {
    try {
      await refreshAllPrices();
    } catch (e: any) {
      console.error("❌ Oracle: Refresh cycle failed:", e.message);
    }
  }, PRICE_REFRESH_INTERVAL_MS);

  console.log(`📡 Oracle: Auto-refresh every ${PRICE_REFRESH_INTERVAL_MS / 1000}s`);
}

/**
 * Stop the oracle refresh loop.
 */
export function stopOracle(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
  initialized = false;
  console.log("📡 Oracle: Stopped");
}

/**
 * Force an immediate refresh of all prices.
 */
export async function forceRefresh(): Promise<void> {
  await refreshAllPrices();
}
