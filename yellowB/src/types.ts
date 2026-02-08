/**
 * Type definitions for psiX Yellow integration
 */

import { type Hex, type Address, keccak256, encodePacked } from "viem";

// Asset enum matching your PerpEngine
export enum Asset {
  TSLA = 0,
  AAPL = 1,
  ETH = 2,
  BTC = 3,
}

export const ASSET_NAMES: Record<Asset, string> = {
  [Asset.TSLA]: "TSLA",
  [Asset.AAPL]: "AAPL",
  [Asset.ETH]: "ETH",
  [Asset.BTC]: "BTC",
};

// ================================================================
// POSITION TYPES
// ================================================================

// Position stored off-chain (tracked in local DB + Yellow app state)
export interface Position {
  id: string;                    // unique position ID
  user: string;                  // user's wallet address
  asset: Asset;                  // asset type
  sizeUsd: bigint;               // position size in USD (1e18)
  margin: bigint;                // collateral deposited (1e6 for USDC)
  entryPrice: bigint;            // entry price (1e18)
  isLong: boolean;               // direction
  entryFundingRate: bigint;      // funding rate at entry
  lastBorrowingUpdate: number;   // timestamp of last borrowing fee application
  createdAt: number;             // timestamp
  updatedAt: number;             // last update timestamp
}

// Serializable version for JSON storage
export interface PositionJSON {
  id: string;
  user: string;
  asset: number;
  sizeUsd: string;
  margin: string;
  entryPrice: string;
  isLong: boolean;
  entryFundingRate: string;
  lastBorrowingUpdate: number;
  createdAt: number;
  updatedAt: number;
}

// ================================================================
// PSIX APP STATE — encoded into Nitrolite appData field
// ================================================================

/**
 * A single position entry in the app state.
 * `hash` is a keccak256 of the full Position object — used for privacy.
 */
export interface PsiXPositionEntry {
  user: Address;
  asset: Asset;
  sizeUsd: string;               // stringified bigint (1e18)
  entryPrice: string;            // stringified bigint (1e18)
  isLong: boolean;
  hash: Hex;                     // keccak256(abi.encodePacked(user,asset,size,entry,isLong))
}

/**
 * Global net delta per asset — the engine's total directional exposure.
 */
export interface GlobalNetDelta {
  [Asset.TSLA]: { longUsd: bigint; shortUsd: bigint; netUsd: bigint };
  [Asset.AAPL]: { longUsd: bigint; shortUsd: bigint; netUsd: bigint };
  [Asset.ETH]:  { longUsd: bigint; shortUsd: bigint; netUsd: bigint };
  [Asset.BTC]:  { longUsd: bigint; shortUsd: bigint; netUsd: bigint };
}

/**
 * The application state that gets signed and submitted to Nitrolite.
 * This is what goes into the `session_data` field of submit_app_state.
 */
export interface PsiXAppState {
  version: number;                          // monotonic counter, bumped on every trade
  timestamp: number;                        // epoch ms
  positions: PsiXPositionEntry[];           // active position array
  globalNetDelta: GlobalNetDelta;           // aggregate exposure
  totalMarginLocked: string;                // stringified bigint — sum of all margin
  positionCount: number;
}

// ================================================================
// TRADE TYPES
// ================================================================

// Trade intent from user
export interface TradeIntent {
  action: "open" | "increase" | "reduce" | "close";
  user: string;                  // user's wallet address
  asset: Asset;
  sizeDeltaUsd: bigint;          // size change (positive)
  marginDelta: bigint;           // margin change (positive for add, negative for remove)
  isLong: boolean;
  maxPrice?: bigint;             // slippage protection
  minPrice?: bigint;
  signature: string;             // user's signature on intent
  timestamp: number;
}

// Trade result
export interface TradeResult {
  success: boolean;
  positionId?: string;
  executionPrice?: bigint;
  pnl?: bigint;                  // for close/reduce
  fee?: bigint;                  // protocol fee charged (open / close / liquidation)
  appStateVersion?: number;      // version of the app state after this trade
  error?: string;
}

// Settlement request (to go on-chain)
export interface SettlementRequest {
  user: string;
  asset: Asset;
  pnl: bigint;                   // net PnL (positive = user profit)
  marginToReturn: bigint;        // collateral to return
  timestamp: number;
  userSignature: string;
  executorSignature: string;
}

// ================================================================
// SETTLEMENT BATCH
// ================================================================

export interface SettlementBatchResult {
  batchId: string;
  timestamp: number;
  appSessionId: string | null;
  globalNetDelta: GlobalNetDelta;
  fundingPayments: FundingPaymentSummary;
  isFinal: boolean;
  success: boolean;
  error?: string;
}

// ================================================================
// FUNDING RATE TYPES
// ================================================================

/**
 * Per-asset funding rate snapshot.
 * fundingRateBps is in basis points per interval (e.g. +5 means longs pay 0.05%).
 * Positive  → longs pay shorts.
 * Negative  → shorts pay longs.
 */
export interface FundingRateSnapshot {
  asset: Asset;
  fundingRateBps: number;        // basis points per settlement interval
  markPrice: bigint;             // engine's mark price (1e18)
  spotPrice: bigint;             // external spot / index price (1e18)
  timestamp: number;
}

/**
 * Summary of funding fees applied during a settlement batch.
 */
export interface FundingPaymentSummary {
  totalFundingCollected: bigint;   // fees taken from positions (net)
  perAsset: Record<number, {
    rate: number;                   // funding rate in bps
    longsPaid: bigint;             // total paid by longs
    shortsPaid: bigint;            // total paid by shorts
    positionsAffected: number;
  }>;
}

// ================================================================
// YELLOW TYPES
// ================================================================

// Yellow channel state for our app
export interface YellowAppState {
  channelId: string;
  netLongExposure: Record<Asset, bigint>;   // net long exposure per asset
  netShortExposure: Record<Asset, bigint>;  // net short exposure per asset
  totalMargin: bigint;                       // total margin in channel
  lastUpdate: number;
}

// Price feed
export interface PriceFeed {
  asset: Asset;
  price: bigint;                 // 1e18 scaled
  timestamp: number;
}

// ================================================================
// CONVERSION HELPERS
// ================================================================

export function positionToJSON(pos: Position): PositionJSON {
  return {
    id: pos.id,
    user: pos.user,
    asset: pos.asset,
    sizeUsd: pos.sizeUsd.toString(),
    margin: pos.margin.toString(),
    entryPrice: pos.entryPrice.toString(),
    isLong: pos.isLong,
    entryFundingRate: pos.entryFundingRate.toString(),
    lastBorrowingUpdate: pos.lastBorrowingUpdate,
    createdAt: pos.createdAt,
    updatedAt: pos.updatedAt,
  };
}

export function positionFromJSON(json: PositionJSON): Position {
  return {
    id: json.id,
    user: json.user,
    asset: json.asset as Asset,
    sizeUsd: BigInt(json.sizeUsd),
    margin: BigInt(json.margin),
    entryPrice: BigInt(json.entryPrice),
    isLong: json.isLong,
    entryFundingRate: BigInt(json.entryFundingRate),
    lastBorrowingUpdate: json.lastBorrowingUpdate ?? json.createdAt,
    createdAt: json.createdAt,
    updatedAt: json.updatedAt,
  };
}

/**
 * Build a PsiXPositionEntry from a Position (for app state encoding).
 * The hash is a keccak256 of the packed position data for privacy.
 * Falls back to a simple hash if the user address isn't a valid EVM address.
 */
export function positionToAppEntry(pos: Position): PsiXPositionEntry {
  let hash: Hex;
  try {
    hash = keccak256(
      encodePacked(
        ["address", "uint8", "uint256", "uint256", "bool"],
        [pos.user as Address, pos.asset, pos.sizeUsd, pos.entryPrice, pos.isLong]
      )
    );
  } catch {
    // Fallback for non-EVM addresses (e.g. test data)
    hash = keccak256(
      encodePacked(
        ["string", "uint8", "uint256", "uint256", "bool"],
        [pos.user, pos.asset, pos.sizeUsd, pos.entryPrice, pos.isLong]
      )
    );
  }

  return {
    user: pos.user as Address,
    asset: pos.asset,
    sizeUsd: pos.sizeUsd.toString(),
    entryPrice: pos.entryPrice.toString(),
    isLong: pos.isLong,
    hash: hash as Hex,
  };
}

/**
 * Serialize a PsiXAppState to a JSON string for `session_data`.
 */
export function serializeAppState(state: PsiXAppState): string {
  return JSON.stringify({
    ...state,
    globalNetDelta: Object.fromEntries(
      Object.entries(state.globalNetDelta).map(([k, v]) => [
        k,
        {
          longUsd: v.longUsd.toString(),
          shortUsd: v.shortUsd.toString(),
          netUsd: v.netUsd.toString(),
        },
      ])
    ),
  });
}

/**
 * Deserialize a PsiXAppState from a JSON string (as stored in `session_data`).
 * Returns null if the string is not valid.
 */
export function deserializeAppState(raw: string): PsiXAppState | null {
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj.version !== "number" || !Array.isArray(obj.positions)) {
      return null;
    }

    // Rebuild globalNetDelta with BigInts
    const delta: GlobalNetDelta = {
      [Asset.TSLA]: { longUsd: 0n, shortUsd: 0n, netUsd: 0n },
      [Asset.AAPL]: { longUsd: 0n, shortUsd: 0n, netUsd: 0n },
      [Asset.ETH]:  { longUsd: 0n, shortUsd: 0n, netUsd: 0n },
      [Asset.BTC]:  { longUsd: 0n, shortUsd: 0n, netUsd: 0n },
    };

    if (obj.globalNetDelta) {
      for (const [k, v] of Object.entries(obj.globalNetDelta) as [string, any][]) {
        const assetKey = Number(k) as Asset;
        if (assetKey in delta) {
          delta[assetKey] = {
            longUsd: BigInt(v.longUsd || "0"),
            shortUsd: BigInt(v.shortUsd || "0"),
            netUsd: BigInt(v.netUsd || "0"),
          };
        }
      }
    }

    return {
      version: obj.version,
      timestamp: obj.timestamp,
      positions: obj.positions as PsiXPositionEntry[],
      globalNetDelta: delta,
      totalMarginLocked: obj.totalMarginLocked || "0",
      positionCount: obj.positionCount || obj.positions.length,
    };
  } catch {
    return null;
  }
}

/**
 * Convert a PsiXPositionEntry (from app state) back into a full Position.
 * Missing fields (id, margin, timestamps) are filled with sensible defaults.
 */
export function appEntryToPosition(entry: PsiXPositionEntry, idSuffix?: string): Position {
  const now = Date.now();
  return {
    id: `pos_rehydrated_${idSuffix || randomId()}`,
    user: entry.user.toLowerCase(),
    asset: entry.asset,
    sizeUsd: BigInt(entry.sizeUsd),
    // Estimate margin as size / 10 (10x leverage default) — will be corrected by next trade
    margin: BigInt(entry.sizeUsd) / 10n,
    entryPrice: BigInt(entry.entryPrice),
    isLong: entry.isLong,
    entryFundingRate: 0n,
    lastBorrowingUpdate: now,
    createdAt: now,
    updatedAt: now,
  };
}

function randomId(): string {
  return Math.random().toString(36).slice(2, 18);
}
