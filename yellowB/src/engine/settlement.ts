/**
 * Settlement Module — Periodic batch settlement via Yellow Adjudicator.
 *
 * settleBatch() runs on a setInterval. It:
 *   1. Calculates funding rates and applies funding fees to every open position.
 *   2. Computes the GlobalNetDelta from all active positions.
 *   3. Builds a "final" PsiXAppState and signs it.
 *   4. Closes the current app session (marks the state as final on Yellow).
 *   5. A new app session is lazily created on the next trade.
 *
 * Funding rate model:
 *   rate = clamp( (markPrice − spotPrice) / spotPrice , ±MAX_RATE )
 *   Positive rate → longs pay shorts (market premium).
 *   Negative rate → shorts pay longs (market discount).
 *   Fee per position = sizeUsd × |rate| / 10000  (rate is in bps).
 *   Fee is deducted from the position's margin.
 */

import { randomBytes } from "crypto";
import { getYellowClient } from "../client.js";
import * as positions from "./positions.js";
import { getPrice } from "./trading.js";
import { getOraclePrice } from "./oracle.js";
import {
  Asset,
  ASSET_NAMES,
  PsiXAppState,
  GlobalNetDelta,
  SettlementBatchResult,
  FundingRateSnapshot,
  FundingPaymentSummary,
  positionToAppEntry,
  serializeAppState,
  Position,
} from "../types.js";

// ================================================================
// CONFIG
// ================================================================

/** How often to settle, in milliseconds. Default: 5 minutes. */
const SETTLEMENT_INTERVAL_MS = Number(process.env.SETTLEMENT_INTERVAL_MS) || 5 * 60 * 1000;

/** Minimum position count to trigger a settlement (skip if nothing to settle). */
const MIN_POSITIONS_TO_SETTLE = 0;

/**
 * Maximum absolute funding rate per interval, in basis points.
 * 100 bps = 1% per interval. Prevents runaways on illiquid assets.
 */
const MAX_FUNDING_RATE_BPS = Number(process.env.MAX_FUNDING_RATE_BPS) || 100;

/**
 * Spot prices — now sourced from the Oracle module (Alpha Vantage).
 *
 * The oracle fetches real market prices for TSLA, AAPL, ETH, BTC.
 * `getSpotPrice()` reads directly from the oracle.
 * `updateSpotPrice()` overrides the oracle price (useful for testing).
 *
 * In the funding rate model the "mark" price is the engine's trading
 * price and the "spot" is the oracle price — the spread drives funding.
 */
const spotOverrides: Partial<Record<Asset, bigint>> = {};

let settlementTimer: NodeJS.Timeout | null = null;
let batchCount = 0;
let lastSettlement: SettlementBatchResult | null = null;
let lastFundingSnapshots: FundingRateSnapshot[] = [];

// ================================================================
// SPOT PRICE API (oracle-backed, with optional override)
// ================================================================

export function updateSpotPrice(asset: Asset, price: bigint): void {
  spotOverrides[asset] = price;
}

export function getSpotPrice(asset: Asset): bigint {
  // Use explicit override if set, otherwise read live from oracle
  if (spotOverrides[asset] !== undefined) return spotOverrides[asset]!;
  return getOraclePrice(asset);
}

export function getLastFundingSnapshots(): FundingRateSnapshot[] {
  return lastFundingSnapshots;
}

// ================================================================
// FUNDING RATE CALCULATION
// ================================================================

/**
 * Compute per-asset funding rates.
 *
 * Formula:
 *   rate_bps = ((markPrice − spotPrice) * 10000) / spotPrice
 *   Clamped to ±MAX_FUNDING_RATE_BPS.
 *
 * We also weight by OI imbalance: if OI is perfectly balanced the rate
 * is halved (less urgency to rebalance).
 *
 *   imbalanceFactor = |netOI| / totalOI   (0 = balanced, 1 = one-sided)
 *   effectiveRate = rate_bps * (0.5 + 0.5 * imbalanceFactor)
 */
function computeFundingRates(delta: GlobalNetDelta): FundingRateSnapshot[] {
  const snapshots: FundingRateSnapshot[] = [];
  const now = Date.now();

  for (const asset of [Asset.TSLA, Asset.AAPL, Asset.ETH, Asset.BTC]) {
    const markPrice = getPrice(asset);
    const spot = getSpotPrice(asset);

    if (spot === 0n) {
      snapshots.push({ asset, fundingRateBps: 0, markPrice, spotPrice: spot, timestamp: now });
      continue;
    }

    // Base rate in bps: (mark - spot) / spot * 10000
    const spreadBps = Number((markPrice - spot) * 10000n / spot);

    // OI imbalance factor
    const d = delta[asset];
    const totalOI = d.longUsd + d.shortUsd;
    let imbalanceFactor = 1.0;
    if (totalOI > 0n) {
      const absNet = d.netUsd >= 0n ? d.netUsd : -d.netUsd;
      imbalanceFactor = Number(absNet * 1000n / totalOI) / 1000; // 0..1
    }

    // Effective rate = base rate * (0.5 + 0.5 * imbalance)
    let effectiveRate = Math.round(spreadBps * (0.5 + 0.5 * imbalanceFactor));

    // Clamp
    effectiveRate = Math.max(-MAX_FUNDING_RATE_BPS, Math.min(MAX_FUNDING_RATE_BPS, effectiveRate));

    snapshots.push({
      asset,
      fundingRateBps: effectiveRate,
      markPrice,
      spotPrice: spot,
      timestamp: now,
    });
  }

  return snapshots;
}

/**
 * Apply funding fees to every open position and return a summary.
 *
 * For each asset with a nonzero funding rate:
 *   • If rate > 0: longs pay, shorts receive.
 *   • If rate < 0: shorts pay, longs receive.
 *
 * "Pay" means: deduct fee from position.margin.
 * "Receive" means: add fee to position.margin (virtual — they'd actually get it at settlement).
 *
 * fee = position.sizeUsd * |rate| / 10000
 *
 * Updates `position.entryFundingRate` to track cumulative funding.
 */
function applyFundingRates(snapshots: FundingRateSnapshot[]): FundingPaymentSummary {
  const summary: FundingPaymentSummary = {
    totalFundingCollected: 0n,
    perAsset: {},
  };

  const allPositions = positions.getAllPositions();

  for (const snap of snapshots) {
    if (snap.fundingRateBps === 0) continue;

    const assetPositions = allPositions.filter((p) => p.asset === snap.asset);
    if (assetPositions.length === 0) continue;

    const absRate = Math.abs(snap.fundingRateBps);
    let longsPaid = 0n;
    let shortsPaid = 0n;
    let affected = 0;

    for (const pos of assetPositions) {
      // fee = size * |rate| / 10000
      const fee = (pos.sizeUsd * BigInt(absRate)) / 10000n;

      if (snap.fundingRateBps > 0) {
        // Longs pay, shorts receive
        if (pos.isLong) {
          pos.margin = pos.margin > fee ? pos.margin - fee : 0n;
          longsPaid += fee;
        } else {
          pos.margin += fee;
          shortsPaid -= fee; // negative means received
        }
      } else {
        // Shorts pay, longs receive
        if (!pos.isLong) {
          pos.margin = pos.margin > fee ? pos.margin - fee : 0n;
          shortsPaid += fee;
        } else {
          pos.margin += fee;
          longsPaid -= fee; // negative means received
        }
      }

      // Track cumulative funding rate on the position
      pos.entryFundingRate += BigInt(snap.fundingRateBps);
      affected++;

      // Persist the margin/funding update
      positions.updatePosition(pos.id, {
        margin: pos.margin,
        entryFundingRate: pos.entryFundingRate,
      });
    }

    const netCollected = longsPaid + shortsPaid; // net flow to the engine
    summary.totalFundingCollected += netCollected;
    summary.perAsset[snap.asset] = {
      rate: snap.fundingRateBps,
      longsPaid,
      shortsPaid,
      positionsAffected: affected,
    };

    const dir = snap.fundingRateBps > 0 ? "longs→shorts" : "shorts→longs";
    console.log(
      `   💸 ${ASSET_NAMES[snap.asset]} funding: ${snap.fundingRateBps} bps (${dir}) | affected: ${affected}`
    );
  }

  return summary;
}

// ================================================================
// BORROWING FEES (matches PerpEngine._applyBorrowingFee)
// ================================================================

/**
 * Borrowing rate: 10% annual (1000 bps) on position size.
 * Applied to every open position based on time elapsed since last update.
 *
 * Formula (matching PerpEngine.sol):
 *   fee = sizeUsd * borrowingRateAnnualBps * elapsedMs / (365 days in ms) / 10000
 */
const BORROWING_RATE_ANNUAL_BPS = 1000n; // 10% annual
const MS_PER_YEAR = BigInt(365 * 24 * 60 * 60 * 1000);

function applyBorrowingFees(): void {
  const allPositions = positions.getAllPositions();
  const now = Date.now();
  let totalBorrowingFees = 0n;

  for (const pos of allPositions) {
    const elapsedMs = BigInt(now - pos.lastBorrowingUpdate);
    if (elapsedMs <= 0n) continue;

    // fee = sizeUsd * 1000 * elapsed / (365 days) / 10000
    const fee = (pos.sizeUsd * BORROWING_RATE_ANNUAL_BPS * elapsedMs) / MS_PER_YEAR / 10000n;
    if (fee === 0n) continue;

    if (fee >= pos.margin) {
      // Position is effectively underwater from borrowing fees alone —
      // don't wipe it out here; the liquidation check will handle it.
      console.warn(`   ⚠️ Borrowing fee ($${fee.toString()}) exceeds margin for ${pos.id}`);
      continue;
    }

    pos.margin -= fee;
    totalBorrowingFees += fee;

    positions.updatePosition(pos.id, {
      margin: pos.margin,
      lastBorrowingUpdate: now,
    });
  }

  if (totalBorrowingFees > 0n) {
    console.log(`   📊 Borrowing fees collected: $${totalBorrowingFees.toString()}`);
  }
}

// ================================================================
// CORE
// ================================================================

/**
 * Execute a single settlement batch.
 *
 * Steps:
 *   1. Compute GlobalNetDelta.
 *   2. Calculate funding rates from mark-spot spread.
 *   3. Apply funding fees to every open position.
 *   4. Build the final PsiXAppState (isFinal = true).
 *   5. Submit the final state via submit_app_state → then close_app_session.
 *   6. Log results.
 */
export async function settleBatch(): Promise<SettlementBatchResult> {
  const batchId = `batch_${Date.now()}_${randomBytes(4).toString("hex")}`;
  batchCount++;

  console.log(`\n💎 ===== SETTLEMENT BATCH #${batchCount} (${batchId}) =====`);

  const emptyFunding: FundingPaymentSummary = { totalFundingCollected: 0n, perAsset: {} };

  const client = getYellowClient();
  if (!client || !client.isConnected()) {
    const result: SettlementBatchResult = {
      batchId,
      timestamp: Date.now(),
      appSessionId: null,
      globalNetDelta: emptyDelta(),
      fundingPayments: emptyFunding,
      isFinal: false,
      success: false,
      error: "Yellow client not connected",
    };
    lastSettlement = result;
    console.warn("⚠️ Settlement skipped — not connected to Yellow");
    return result;
  }

  const allPositions = positions.getAllPositions();
  if (allPositions.length < MIN_POSITIONS_TO_SETTLE) {
    const result: SettlementBatchResult = {
      batchId,
      timestamp: Date.now(),
      appSessionId: client.getAppSessionId(),
      globalNetDelta: emptyDelta(),
      fundingPayments: emptyFunding,
      isFinal: false,
      success: true,
      error: `Skipped — only ${allPositions.length} positions (min: ${MIN_POSITIONS_TO_SETTLE})`,
    };
    lastSettlement = result;
    console.log("⏭️ Settlement skipped — insufficient positions");
    return result;
  }

  try {
    // 1. Compute global net delta
    const globalNetDelta = positions.calculateGlobalNetDelta();

    logDelta(globalNetDelta);

    // 2. Calculate funding rates from mark–spot spread
    const fundingSnapshots = computeFundingRates(globalNetDelta);
    lastFundingSnapshots = fundingSnapshots;

    console.log("📈 Funding rate snapshots:");
    for (const snap of fundingSnapshots) {
      const dir = snap.fundingRateBps > 0 ? "longs pay" : snap.fundingRateBps < 0 ? "shorts pay" : "neutral";
      console.log(
        `   ${ASSET_NAMES[snap.asset].padEnd(5)} | mark: ${snap.markPrice.toString().slice(0, 12)}… | spot: ${snap.spotPrice.toString().slice(0, 12)}… | rate: ${snap.fundingRateBps} bps (${dir})`
      );
    }

    // 3. Apply funding fees to positions (mutates margin in-place)
    const fundingPayments = applyFundingRates(fundingSnapshots);

    if (fundingPayments.totalFundingCollected !== 0n) {
      console.log(`   Net funding flow: ${fundingPayments.totalFundingCollected.toString()}`);
    }

    // 3b. Apply borrowing fees (matching PerpEngine._applyBorrowingFee)
    //     fee = sizeUsd * borrowingRateAnnualBps * elapsed / (365 days in ms) / 10000
    applyBorrowingFees();

    // 4. Recompute delta after funding adjustments (margins changed)
    const updatedDelta = positions.calculateGlobalNetDelta();

    // 5. Build the "final" app state
    const updatedPositions = positions.getAllPositions();
    const finalAppState: PsiXAppState = {
      version: client.getAppStateVersion() + 1,
      timestamp: Date.now(),
      positions: updatedPositions.map(positionToAppEntry),
      globalNetDelta: updatedDelta,
      totalMarginLocked: positions.getTotalMargin().toString(),
      positionCount: updatedPositions.length,
    };

    const sessionData = serializeAppState(finalAppState);

    // 6. Submit the final state, then close the app session.
    const appSessionId = client.getAppSessionId();

    if (!appSessionId) {
      await client.ensureAppSession();
    }

    // Submit the final snapshot
    await client.submitAppState(sessionData);

    // Close → triggers on-chain settlement via Adjudicator
    await client.closeAppSession(sessionData);

    // Immediately reopen a new app session so there's never a gap
    try {
      const newSessionId = await client.ensureAppSession();
      console.log(`🔄 New app session opened: ${newSessionId}`);
    } catch (e: any) {
      console.warn(`⚠️ Could not reopen app session after settlement: ${e.message}`);
      console.warn("   Will be created lazily on next trade.");
    }

    console.log(`✅ Settlement batch #${batchCount} complete`);

    const result: SettlementBatchResult = {
      batchId,
      timestamp: Date.now(),
      appSessionId: appSessionId || client.getAppSessionId(),
      globalNetDelta: updatedDelta,
      fundingPayments,
      isFinal: true,
      success: true,
    };
    lastSettlement = result;
    return result;
  } catch (e: any) {
    console.error(`❌ Settlement batch #${batchCount} failed:`, e?.message || String(e));

    const result: SettlementBatchResult = {
      batchId,
      timestamp: Date.now(),
      appSessionId: client.getAppSessionId(),
      globalNetDelta: positions.calculateGlobalNetDelta(),
      fundingPayments: emptyFunding,
      isFinal: false,
      success: false,
      error: e?.message || String(e),
    };
    lastSettlement = result;
    return result;
  }
}

// ================================================================
// SCHEDULER
// ================================================================

/**
 * Start the periodic settlement loop.
 */
export function startSettlementLoop(): void {
  if (settlementTimer) {
    console.warn("⚠️ Settlement loop already running");
    return;
  }

  console.log(`⏰ Settlement loop started — interval: ${SETTLEMENT_INTERVAL_MS / 1000}s`);
  console.log(`   Max funding rate: ±${MAX_FUNDING_RATE_BPS} bps per interval`);

  settlementTimer = setInterval(async () => {
    try {
      await settleBatch();
    } catch (e: any) {
      console.error("❌ Unhandled settlement error:", e?.message || String(e));
    }
  }, SETTLEMENT_INTERVAL_MS);
}

/**
 * Stop the periodic settlement loop.
 */
export function stopSettlementLoop(): void {
  if (settlementTimer) {
    clearInterval(settlementTimer);
    settlementTimer = null;
    console.log("⏹️ Settlement loop stopped");
  }
}

/**
 * Get info about the last settlement batch.
 */
export function getLastSettlement(): SettlementBatchResult | null {
  return lastSettlement;
}

/**
 * Get settlement stats.
 */
export function getSettlementStats(): {
  batchCount: number;
  intervalMs: number;
  isRunning: boolean;
  maxFundingRateBps: number;
  lastFundingRates: FundingRateSnapshot[];
  lastBatch: SettlementBatchResult | null;
} {
  return {
    batchCount,
    intervalMs: SETTLEMENT_INTERVAL_MS,
    isRunning: !!settlementTimer,
    maxFundingRateBps: MAX_FUNDING_RATE_BPS,
    lastFundingRates: lastFundingSnapshots,
    lastBatch: lastSettlement,
  };
}

// ================================================================
// HELPERS
// ================================================================

function emptyDelta(): GlobalNetDelta {
  return {
    [Asset.TSLA]: { longUsd: 0n, shortUsd: 0n, netUsd: 0n },
    [Asset.AAPL]: { longUsd: 0n, shortUsd: 0n, netUsd: 0n },
    [Asset.ETH]:  { longUsd: 0n, shortUsd: 0n, netUsd: 0n },
    [Asset.BTC]:  { longUsd: 0n, shortUsd: 0n, netUsd: 0n },
  };
}

function logDelta(delta: GlobalNetDelta): void {
  console.log("📊 Global Net Delta:");
  for (const asset of [Asset.TSLA, Asset.AAPL, Asset.ETH, Asset.BTC]) {
    const d = delta[asset];
    const dir = d.netUsd > 0n ? "NET LONG" : d.netUsd < 0n ? "NET SHORT" : "BALANCED";
    console.log(
      `   ${ASSET_NAMES[asset].padEnd(5)} | Long: $${d.longUsd.toString().padStart(12)} | Short: $${d.shortUsd.toString().padStart(12)} | ${dir}`
    );
  }
}
