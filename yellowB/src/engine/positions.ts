/**
 * Position Management - Off-chain position tracking
 * Replaces the Merkle tree approach with a simple DB
 *
 * On startup, attempts to re-hydrate positions from the Yellow ClearNode's
 * last signed app state. Falls back to the local JSON file if ClearNode
 * data is unavailable or empty.
 */

import { randomBytes } from "crypto";
import { 
  Position, 
  PositionJSON, 
  Asset, 
  positionToJSON, 
  positionFromJSON,
  ASSET_NAMES,
  GlobalNetDelta,
  PsiXAppState,
  deserializeAppState,
  appEntryToPosition,
} from "../types.js";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DB_PATH = path.join(__dirname, "../../data/positions.json");

interface PositionsDB {
  positions: PositionJSON[];
  lastUpdate: number;
}

// In-memory cache
let positionsCache: Map<string, Position> = new Map();
let initialized = false;

/**
 * Initialize the positions database from the local JSON file.
 * This is the synchronous first phase — ClearNode re-hydration happens
 * later in `rehydrateFromClearNode()` once the Yellow client is connected.
 */
export function initPositionsDB(): void {
  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  if (fs.existsSync(DB_PATH)) {
    try {
      const data = JSON.parse(fs.readFileSync(DB_PATH, "utf-8")) as PositionsDB;
      positionsCache.clear();
      for (const pj of data.positions) {
        const pos = positionFromJSON(pj);
        positionsCache.set(pos.id, pos);
      }
      console.log(`📂 Loaded ${positionsCache.size} positions from local DB`);
    } catch (e) {
      console.warn("⚠️ Could not load positions DB, starting fresh");
      positionsCache.clear();
    }
  }

  initialized = true;
}

/**
 * Re-hydrate positions from the Yellow ClearNode's last signed app state.
 *
 * Flow:
 *   1. Call client.getAppSessions() to find the latest open/closed session.
 *   2. Extract the `session_data` field (contains serialized PsiXAppState).
 *   3. Deserialize and rebuild positions map from the entry list.
 *   4. Merge with local DB — ClearNode is the source of truth for any
 *      position that appears in both.
 *
 * @returns number of positions recovered from ClearNode
 */
export async function rehydrateFromClearNode(client: {
  getAppSessions: () => Promise<any>;
  getAppStateVersion: () => number;
}): Promise<number> {
  if (!initialized) initPositionsDB();

  console.log("🔄 Attempting to re-hydrate positions from Yellow ClearNode...");

  try {
    const sessionsResponse = await client.getAppSessions();

    // The response may be { app_sessions: [...] } or an array directly
    const sessions: any[] = Array.isArray(sessionsResponse?.app_sessions || sessionsResponse)
      ? (sessionsResponse?.app_sessions || sessionsResponse)
      : [];

    if (sessions.length === 0) {
      console.log("ℹ️ No app sessions found on ClearNode — keeping local DB");
      return 0;
    }

    // Find the most recent session that has session_data.
    // Prefer open sessions, then closed ones (sorted by version desc).
    const sorted = [...sessions].sort((a: any, b: any) => {
      // Prefer open over closed
      const aOpen = a.status === "open" || a.status === "active" ? 1 : 0;
      const bOpen = b.status === "open" || b.status === "active" ? 1 : 0;
      if (aOpen !== bOpen) return bOpen - aOpen;
      // Then by version descending
      return (b.version || 0) - (a.version || 0);
    });

    let recoveredState: PsiXAppState | null = null;
    let sourceSession: any = null;

    for (const session of sorted) {
      const rawData = session.session_data || session.sessionData || session.data;
      if (!rawData || typeof rawData !== "string") continue;

      const parsed = deserializeAppState(rawData);
      if (parsed && parsed.positions.length > 0) {
        recoveredState = parsed;
        sourceSession = session;
        break;
      }
    }

    if (!recoveredState || recoveredState.positions.length === 0) {
      console.log("ℹ️ ClearNode sessions found but no position data in session_data — keeping local DB");
      return 0;
    }

    // Build a lookup of existing local positions by (user+asset) for merging
    const localLookup = new Map<string, Position>();
    for (const pos of positionsCache.values()) {
      localLookup.set(`${pos.user.toLowerCase()}_${pos.asset}`, pos);
    }

    let rehydratedCount = 0;
    const newCache = new Map<string, Position>();

    for (let i = 0; i < recoveredState.positions.length; i++) {
      const entry = recoveredState.positions[i];
      const key = `${entry.user.toLowerCase()}_${entry.asset}`;
      const localPos = localLookup.get(key);

      if (localPos) {
        // Local position exists — update size/price from ClearNode but keep
        // margin, timestamps, and id from local (local has richer data).
        localPos.sizeUsd = BigInt(entry.sizeUsd);
        localPos.entryPrice = BigInt(entry.entryPrice);
        localPos.isLong = entry.isLong;
        localPos.updatedAt = Date.now();
        newCache.set(localPos.id, localPos);
        localLookup.delete(key); // mark as consumed
      } else {
        // New position from ClearNode not in local DB — create it
        const pos = appEntryToPosition(entry, `${i}`);
        newCache.set(pos.id, pos);
      }
      rehydratedCount++;
    }

    // Keep any local positions NOT found on ClearNode
    // (they may be newer trades that happened after the last ClearNode state).
    for (const pos of localLookup.values()) {
      newCache.set(pos.id, pos);
    }

    positionsCache = newCache;
    saveDB();

    console.log(`✅ Re-hydrated ${rehydratedCount} position(s) from ClearNode`);
    console.log(`   Source session: ${sourceSession.app_session_id || sourceSession.appSessionId || "unknown"}`);
    console.log(`   State version: ${recoveredState.version}`);
    console.log(`   Total positions in DB now: ${positionsCache.size}`);

    return rehydratedCount;
  } catch (e: any) {
    console.warn(`⚠️ Re-hydration from ClearNode failed: ${e.message}`);
    console.warn("   Falling back to local DB (already loaded).");
    return 0;
  }
}

/**
 * Save positions to disk
 */
function saveDB(): void {
  const data: PositionsDB = {
    positions: Array.from(positionsCache.values()).map(positionToJSON),
    lastUpdate: Date.now(),
  };
  fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2));
}

/**
 * Generate a unique position ID
 */
function generatePositionId(): string {
  return "pos_" + randomBytes(16).toString("hex");
}

/**
 * Get a position by user, asset, AND direction.
 * A user can have both a LONG and a SHORT on the same asset simultaneously.
 */
export function getPosition(user: string, asset: Asset, isLong?: boolean): Position | null {
  if (!initialized) initPositionsDB();
  
  for (const pos of positionsCache.values()) {
    if (pos.user.toLowerCase() === user.toLowerCase() && pos.asset === asset) {
      // If direction is specified, match it; otherwise return the first match
      if (isLong === undefined || pos.isLong === isLong) {
        return pos;
      }
    }
  }
  return null;
}

/**
 * Get all positions for a user
 */
export function getUserPositions(user: string): Position[] {
  if (!initialized) initPositionsDB();
  
  const result: Position[] = [];
  for (const pos of positionsCache.values()) {
    if (pos.user.toLowerCase() === user.toLowerCase()) {
      result.push(pos);
    }
  }
  return result;
}

/**
 * Get all positions
 */
export function getAllPositions(): Position[] {
  if (!initialized) initPositionsDB();
  return Array.from(positionsCache.values());
}

/**
 * Create a new position
 */
export function createPosition(
  user: string,
  asset: Asset,
  sizeUsd: bigint,
  margin: bigint,
  entryPrice: bigint,
  isLong: boolean,
  entryFundingRate: bigint = 0n
): Position {
  if (!initialized) initPositionsDB();

  // Only block if same user + same asset + same direction already exists
  const existing = getPosition(user, asset, isLong);
  if (existing) {
    throw new Error(`${isLong ? "LONG" : "SHORT"} position already exists for ${user} on ${ASSET_NAMES[asset]}. Use 'increase' to add to it.`);
  }

  const now = Date.now();
  const position: Position = {
    id: generatePositionId(),
    user: user.toLowerCase(),
    asset,
    sizeUsd,
    margin,
    entryPrice,
    isLong,
    entryFundingRate,
    lastBorrowingUpdate: now,
    createdAt: now,
    updatedAt: now,
  };

  positionsCache.set(position.id, position);
  saveDB();

  console.log(`📈 Created position: ${position.id} | ${user} | ${ASSET_NAMES[asset]} | ${isLong ? "LONG" : "SHORT"} | $${sizeUsd.toString()}`);
  
  return position;
}

/**
 * Update an existing position (for increase/reduce)
 */
export function updatePosition(
  positionId: string,
  updates: Partial<Pick<Position, "sizeUsd" | "margin" | "entryPrice" | "entryFundingRate" | "lastBorrowingUpdate">>
): Position {
  if (!initialized) initPositionsDB();

  const position = positionsCache.get(positionId);
  if (!position) {
    throw new Error(`Position not found: ${positionId}`);
  }

  if (updates.sizeUsd !== undefined) position.sizeUsd = updates.sizeUsd;
  if (updates.margin !== undefined) position.margin = updates.margin;
  if (updates.entryPrice !== undefined) position.entryPrice = updates.entryPrice;
  if (updates.entryFundingRate !== undefined) position.entryFundingRate = updates.entryFundingRate;
  if (updates.lastBorrowingUpdate !== undefined) position.lastBorrowingUpdate = updates.lastBorrowingUpdate;
  position.updatedAt = Date.now();

  positionsCache.set(positionId, position);
  saveDB();

  console.log(`📝 Updated position: ${positionId} | size=$${position.sizeUsd.toString()} | margin=$${position.margin.toString()}`);

  return position;
}

/**
 * Close (delete) a position
 */
export function closePosition(positionId: string): Position {
  if (!initialized) initPositionsDB();

  const position = positionsCache.get(positionId);
  if (!position) {
    throw new Error(`Position not found: ${positionId}`);
  }

  positionsCache.delete(positionId);
  saveDB();

  console.log(`📉 Closed position: ${positionId} | ${position.user} | ${ASSET_NAMES[position.asset]}`);

  return position;
}

/**
 * Calculate PnL for a position at current price
 */
export function calculatePnL(position: Position, currentPrice: bigint): bigint {
  // PnL = (currentPrice - entryPrice) * size / entryPrice
  // For shorts: PnL = (entryPrice - currentPrice) * size / entryPrice
  
  const priceDelta = position.isLong 
    ? currentPrice - position.entryPrice
    : position.entryPrice - currentPrice;
  
  // sizeUsd is the notional value at entry
  // PnL = sizeUsd * priceDelta / entryPrice
  const pnl = (position.sizeUsd * priceDelta) / position.entryPrice;
  
  return pnl;
}

/**
 * Check if a position is liquidatable
 * Liquidation when: margin + pnl < maintenanceMargin (10% of size)
 */
/**
 * Check if a position is liquidatable.
 * Matches PerpEngine.sol isLiquidatable():
 *   netCollateral = collateral + pnl - borrowingFee
 *   ratioBps = netCollateral * 10000 / sizeUsd
 *   liquidatable if ratioBps < minCollateralRatioBps (1000 = 10%)
 */
export function isLiquidatable(position: Position, currentPrice: bigint): boolean {
  const pnl = calculatePnL(position, currentPrice);

  // Borrowing fee since last interaction (matching PerpEngine)
  const BORROWING_RATE_ANNUAL_BPS = 1000n; // 10%
  const MS_PER_YEAR = BigInt(365 * 24 * 60 * 60 * 1000);
  const elapsedMs = BigInt(Date.now() - position.lastBorrowingUpdate);
  const borrowingFee = (position.sizeUsd * BORROWING_RATE_ANNUAL_BPS * elapsedMs) / MS_PER_YEAR / 10000n;

  const netCollateral = BigInt(position.margin) + pnl - borrowingFee;
  if (netCollateral <= 0n) return true;

  // ratioBps = netCollateral * 10000 / sizeUsd
  const ratioBps = (netCollateral * 10000n) / position.sizeUsd;
  return ratioBps < 1000n; // minCollateralRatioBps = 1000 (10%)
}

/**
 * Get aggregate net exposure per asset
 */
export function getNetExposure(): Record<Asset, { long: bigint; short: bigint }> {
  if (!initialized) initPositionsDB();

  const exposure: Record<Asset, { long: bigint; short: bigint }> = {
    [Asset.TSLA]: { long: 0n, short: 0n },
    [Asset.AAPL]: { long: 0n, short: 0n },
    [Asset.ETH]: { long: 0n, short: 0n },
    [Asset.BTC]: { long: 0n, short: 0n },
  };

  for (const pos of positionsCache.values()) {
    if (pos.isLong) {
      exposure[pos.asset].long += pos.sizeUsd;
    } else {
      exposure[pos.asset].short += pos.sizeUsd;
    }
  }

  return exposure;
}

/**
 * Get total margin held (across all users)
 */
export function getTotalMargin(): bigint {
  if (!initialized) initPositionsDB();

  let total = 0n;
  for (const pos of positionsCache.values()) {
    total += pos.margin;
  }
  return total;
}

/**
 * Get total margin locked by a specific user.
 */
export function getUserTotalMargin(user: string): bigint {
  if (!initialized) initPositionsDB();

  let total = 0n;
  const userLower = user.toLowerCase();
  for (const pos of positionsCache.values()) {
    if (pos.user.toLowerCase() === userLower) {
      total += pos.margin;
    }
  }
  return total;
}

/**
 * Get margin locked by all OTHER users (everyone except `user`).
 * Useful for computing how much of the channel balance is available
 * for a specific user: available = channelBalance - getOtherUsersMargin(user)
 */
export function getOtherUsersMargin(user: string): bigint {
  if (!initialized) initPositionsDB();

  let total = 0n;
  const userLower = user.toLowerCase();
  for (const pos of positionsCache.values()) {
    if (pos.user.toLowerCase() !== userLower) {
      total += pos.margin;
    }
  }
  return total;
}

/**
 * Get a per-user margin breakdown:
 *   { [userAddress]: { marginLocked, positionCount } }
 */
export function getMarginByUser(): Record<string, { marginLocked: bigint; positionCount: number }> {
  if (!initialized) initPositionsDB();

  const result: Record<string, { marginLocked: bigint; positionCount: number }> = {};
  for (const pos of positionsCache.values()) {
    const u = pos.user.toLowerCase();
    if (!result[u]) {
      result[u] = { marginLocked: 0n, positionCount: 0 };
    }
    result[u].marginLocked += pos.margin;
    result[u].positionCount += 1;
  }
  return result;
}

/**
 * Calculate the Global Net Delta — aggregates all users' positions per asset
 * to produce the engine's total directional exposure.
 *
 * This is the key metric that gets signed and submitted to Yellow:
 *   net > 0  →  engine is net-long  (needs to hedge by shorting on-chain)
 *   net < 0  →  engine is net-short (needs to hedge by going long on-chain)
 *   net == 0 →  perfectly balanced, no hedge needed
 */
export function calculateGlobalNetDelta(): GlobalNetDelta {
  if (!initialized) initPositionsDB();

  const delta: GlobalNetDelta = {
    [Asset.TSLA]: { longUsd: 0n, shortUsd: 0n, netUsd: 0n },
    [Asset.AAPL]: { longUsd: 0n, shortUsd: 0n, netUsd: 0n },
    [Asset.ETH]:  { longUsd: 0n, shortUsd: 0n, netUsd: 0n },
    [Asset.BTC]:  { longUsd: 0n, shortUsd: 0n, netUsd: 0n },
  };

  for (const pos of positionsCache.values()) {
    if (pos.isLong) {
      delta[pos.asset].longUsd += pos.sizeUsd;
    } else {
      delta[pos.asset].shortUsd += pos.sizeUsd;
    }
  }

  // Compute net for each asset
  for (const asset of [Asset.TSLA, Asset.AAPL, Asset.ETH, Asset.BTC]) {
    delta[asset].netUsd = delta[asset].longUsd - delta[asset].shortUsd;
  }

  return delta;
}
