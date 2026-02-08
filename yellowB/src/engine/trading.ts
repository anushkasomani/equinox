/**
 * Trading Engine - Executes trades and manages position lifecycle
 * Now submits state to Yellow Nitrolite instead of just logging.
 *
 * Prices come from the Oracle module (Alpha Vantage API — same data
 * source as the on-chain TSLAOracle / AAPLOracle contracts).
 *
 * Fee structure matches PerpEngine.sol:
 *   - Open fee:  10 bps (0.1%) on sizeUsd, deducted from margin
 *   - Close fee: 10 bps (0.1%) on gross return
 *   - Liquidation fee: 50 bps (0.5%)
 *   - Borrowing fee: 10% annual on sizeUsd (applied in settlement)
 *   - Min collateral ratio: 10% (1000 bps)
 *   - Max leverage: 1x–10x
 */

import {
  Asset,
  TradeIntent,
  TradeResult,
  Position,
  ASSET_NAMES,
  PsiXAppState,
  positionToAppEntry,
  serializeAppState,
} from "../types.js";
import * as positions from "./positions.js";
import * as balances from "./balances.js";
import { getYellowClient } from "../client.js";
import { getOraclePrice, setOraclePrice } from "./oracle.js";

// ================================================================
// FEE CONFIGURATION (matches PerpEngine.sol)
// ================================================================

const OPEN_FEE_BPS = 10n;        // 0.1%
const CLOSE_FEE_BPS = 10n;       // 0.1%
const LIQUIDATION_FEE_BPS = 50n;  // 0.5%
const MIN_COLLATERAL_RATIO_BPS = 1000n; // 10%
const MAX_LEVERAGE = 10n;

/**
 * Get current price for an asset from the oracle.
 */
export function getPrice(asset: Asset): bigint {
  return getOraclePrice(asset);
}

/**
 * Set price (for testing / manual override).
 */
export function setPrice(asset: Asset, price: bigint): void {
  setOraclePrice(asset, price);
}

/**
 * Validate a trade intent
 */
function validateTradeIntent(intent: TradeIntent): string | null {
  // Check asset is valid
  if (!(intent.asset in Asset)) {
    return "Invalid asset";
  }

  // Check size is positive for open/increase
  if ((intent.action === "open" || intent.action === "increase") && intent.sizeDeltaUsd <= 0n) {
    return "Size must be positive";
  }

  // Check margin for open
  if (intent.action === "open" && intent.marginDelta <= 0n) {
    return "Margin must be positive for open";
  }

  // Check leverage (max 10x)
  if (intent.action === "open") {
    const leverage = intent.sizeDeltaUsd / intent.marginDelta;
    if (leverage > 10n) {
      return "Leverage exceeds maximum (10x)";
    }
  }

  // Check slippage protection
  const currentPrice = getPrice(intent.asset);
  if (intent.maxPrice && currentPrice > intent.maxPrice) {
    return `Price too high: ${currentPrice} > ${intent.maxPrice}`;
  }
  if (intent.minPrice && currentPrice < intent.minPrice) {
    return `Price too low: ${currentPrice} < ${intent.minPrice}`;
  }

  return null; // Valid
}

/**
 * Execute a trade intent
 */
export async function executeTrade(intent: TradeIntent): Promise<TradeResult> {
  console.log(`\n🔄 Executing trade: ${intent.action} ${ASSET_NAMES[intent.asset]} ${intent.isLong ? "LONG" : "SHORT"}`);

  // Validate
  const validationError = validateTradeIntent(intent);
  if (validationError) {
    return { success: false, error: validationError };
  }

  const currentPrice = getPrice(intent.asset);

  try {
    let result: TradeResult;
    switch (intent.action) {
      case "open":
        result = await executeOpen(intent, currentPrice);
        break;
      case "increase":
        result = await executeIncrease(intent, currentPrice);
        break;
      case "reduce":
        result = await executeReduce(intent, currentPrice);
        break;
      case "close":
        result = await executeClose(intent, currentPrice);
        break;
      default:
        return { success: false, error: "Unknown action" };
    }

    // After a successful trade, build + sign the new PsiXAppState and
    // submit it to Yellow via submit_app_state RPC.
    if (result.success) {
      const version = await buildAndSubmitAppState();
      if (version > 0) {
        result.appStateVersion = version;
      }
    }

    return result;
  } catch (e: any) {
    console.error(`❌ Trade execution failed:`, e.message);
    return { success: false, error: e.message };
  }
}

/**
 * Build the current PsiXAppState from all active positions and submit
 * it to Yellow via the session key + WebSocket.
 *
 * Returns the app state version after submission, or -1 if not connected.
 */
async function buildAndSubmitAppState(): Promise<number> {
  const client = getYellowClient();
  if (!client || !client.isConnected()) return -1;

  try {
    const allPositions = positions.getAllPositions();
    const globalNetDelta = positions.calculateGlobalNetDelta();

    const appState: PsiXAppState = {
      version: client.getAppStateVersion() + 1,
      timestamp: Date.now(),
      positions: allPositions.map(positionToAppEntry),
      globalNetDelta,
      totalMarginLocked: positions.getTotalMargin().toString(),
      positionCount: allPositions.length,
    };

    const sessionData = serializeAppState(appState);
    const result = await client.submitAppState(sessionData);
    return result.version;
  } catch (e: any) {
    console.warn("⚠️ Failed to submit app state to Yellow:", e?.message || String(e));
    return -1;
  }
}

/**
 * Open a new position
 * Matches PerpEngine.sol openPosition():
 *   - Validates leverage (1x–10x)
 *   - Deducts open fee from margin
 *   - Checks min collateral ratio after fee
 */
async function executeOpen(intent: TradeIntent, currentPrice: bigint): Promise<TradeResult> {
  // Check no existing position in the SAME direction
  const existing = positions.getPosition(intent.user, intent.asset, intent.isLong);
  if (existing) {
    return { success: false, error: `${intent.isLong ? "LONG" : "SHORT"} position already exists. Use 'increase' to add to it.` };
  }

  // Validate leverage: 1x–10x (matches PerpEngine: leverage >= 1e6 && leverage <= 10e6)
  const leverage = intent.sizeDeltaUsd * 1000000n / intent.marginDelta;
  if (leverage < 1000000n || leverage > 10000000n) {
    return { success: false, error: `Leverage must be 1x–10x. Got ${Number(leverage) / 1e6}x` };
  }

  // Deduct open fee from margin (same as PerpEngine: openFeeBps = 10 → 0.1%)
  const openFee = (intent.sizeDeltaUsd * OPEN_FEE_BPS) / 10000n;
  if (openFee >= intent.marginDelta) {
    return { success: false, error: "Open fee exceeds margin" };
  }
  const marginAfterFee = intent.marginDelta - openFee;

  // Check min collateral ratio after fee
  const minCollateral = (intent.sizeDeltaUsd * MIN_COLLATERAL_RATIO_BPS) / 10000n;
  if (marginAfterFee < minCollateral) {
    return { success: false, error: `Margin after fee ($${marginAfterFee}) below minimum ($${minCollateral})` };
  }

  // *** BALANCE CHECK: user must have deposited enough ***
  if (!balances.canAfford(intent.user, intent.marginDelta)) {
    const bal = balances.getBalance(intent.user);
    return {
      success: false,
      error: `Insufficient balance. Required: $${(Number(intent.marginDelta) / 1e18).toFixed(4)}, ` +
             `Available: $${(Number(bal.freeBalance) / 1e18).toFixed(4)}. Deposit funds first.`,
    };
  }

  // Lock margin in user's balance ledger (full margin including fee portion)
  balances.lockMargin(intent.user, intent.marginDelta);
  // Deduct fee from locked margin
  balances.deductFee(intent.user, openFee);

  // Create position with margin after fee deduction
  const position = positions.createPosition(
    intent.user,
    intent.asset,
    intent.sizeDeltaUsd,
    marginAfterFee,
    currentPrice,
    intent.isLong,
    0n // entryFundingRate — will be set from cumulative funding
  );

  console.log(`✅ Position opened: ${position.id} | Fee: ${openFee.toString()} (${OPEN_FEE_BPS} bps)`);

  return {
    success: true,
    positionId: position.id,
    executionPrice: currentPrice,
    fee: openFee,
  };
}

/**
 * Increase an existing position
 * Matches PerpEngine.sol increasePosition():
 *   - Fee = addedSizeUsd * openFeeBps / 10000
 *   - Fee is paid from EXISTING collateral (not new deposit)
 *   - Leverage re-checked on newSize / (collateral - fee)  (1x–10x)
 */
async function executeIncrease(intent: TradeIntent, currentPrice: bigint): Promise<TradeResult> {
  const position = positions.getPosition(intent.user, intent.asset, intent.isLong);
  if (!position) {
    return { success: false, error: "No position to increase" };
  }

  const addedSize = intent.sizeDeltaUsd;
  const newSize = position.sizeUsd + addedSize;

  // Fee paid from existing collateral (matching PerpEngine.sol)
  const fee = (addedSize * OPEN_FEE_BPS) / 10000n;
  if (fee >= position.margin) {
    return { success: false, error: "Fee exceeds existing collateral" };
  }

  // Leverage check on net collateral (after fee)
  const netCollateral = position.margin - fee;
  const newLev = newSize * 1000000n / netCollateral;
  if (newLev < 1000000n || newLev > 10000000n) {
    return { success: false, error: `Leverage must be 1x–10x after increase. Got ${Number(newLev) / 1e6}x` };
  }

  // Weighted average entry price
  const newEntryPrice = (position.sizeUsd * position.entryPrice + addedSize * currentPrice) / newSize;

  // *** BALANCE LEDGER: fee is taken from existing locked collateral ***
  balances.deductFee(intent.user, fee);

  // Update position: collateral reduced by fee (matching PerpEngine — fee is transferred out)
  positions.updatePosition(position.id, {
    sizeUsd: newSize,
    margin: netCollateral,
    entryPrice: newEntryPrice,
  });

  console.log(`✅ Position increased: ${position.id} | Fee: ${fee.toString()} (${OPEN_FEE_BPS} bps)`);

  return {
    success: true,
    positionId: position.id,
    executionPrice: currentPrice,
    fee,
  };
}

/**
 * Reduce an existing position
 * Matches PerpEngine.sol reducePosition():
 *   - grossReturn = proportionalCollateral + portionPnl
 *   - closeFee = max(grossReturn, 0) * closeFeeBps / 10000
 *   - netReturn = grossReturn - closeFee
 */
async function executeReduce(intent: TradeIntent, currentPrice: bigint): Promise<TradeResult> {
  const position = positions.getPosition(intent.user, intent.asset, intent.isLong);
  if (!position) {
    return { success: false, error: "No position to reduce" };
  }

  if (intent.sizeDeltaUsd >= position.sizeUsd) {
    return { success: false, error: "Reduce amount exceeds position size. Use 'close' instead." };
  }

  // Close portion ratio (1e18 scale, matching PerpEngine)
  const closePortion = intent.sizeDeltaUsd * BigInt(1e18) / position.sizeUsd;
  const fullPnl = positions.calculatePnL(position, currentPrice);
  const portionPnl = fullPnl * closePortion / BigInt(1e18);
  const proportionalCollateral = position.margin * closePortion / BigInt(1e18);

  // Gross return = proportionalCollateral + portionPnl (matching PerpEngine)
  const grossReturn = proportionalCollateral + portionPnl; // can be negative if loss > collateral

  // Close fee on gross return (only if positive, matching PerpEngine)
  let closeFee = 0n;
  if (grossReturn > 0n) {
    closeFee = (grossReturn * CLOSE_FEE_BPS) / 10000n;
  }

  // *** BALANCE LEDGER: unlock proportional margin and settle PnL ***
  balances.unlockMargin(intent.user, proportionalCollateral);
  if (closeFee > 0n) {
    balances.deductFee(intent.user, closeFee);
  }
  if (portionPnl > 0n) {
    balances.creditPnl(intent.user, portionPnl);
  } else if (portionPnl < 0n) {
    balances.debitPnl(intent.user, -portionPnl);
  }

  // Update position
  const newSize = position.sizeUsd - intent.sizeDeltaUsd;
  const newMargin = position.margin - proportionalCollateral;

  positions.updatePosition(position.id, {
    sizeUsd: newSize,
    margin: newMargin,
  });

  console.log(`✅ Position reduced: ${position.id} | PnL: ${portionPnl.toString()} | Fee: ${closeFee.toString()}`);

  return {
    success: true,
    positionId: position.id,
    executionPrice: currentPrice,
    pnl: portionPnl,
    fee: closeFee,
  };
}

/**
 * Close an entire position
 * Matches PerpEngine.sol closePosition() → reducePosition(fullSize):
 *   - grossReturn = collateral + pnl
 *   - closeFee = max(grossReturn, 0) * closeFeeBps / 10000
 *   - netReturn = grossReturn - closeFee
 */
async function executeClose(intent: TradeIntent, currentPrice: bigint): Promise<TradeResult> {
  const position = positions.getPosition(intent.user, intent.asset, intent.isLong);
  if (!position) {
    return { success: false, error: "No position to close" };
  }

  // Calculate final PnL
  const pnl = positions.calculatePnL(position, currentPrice);

  // Gross return = collateral + pnl (matching PerpEngine reducePosition)
  const grossReturn = position.margin + pnl; // bigint arithmetic (can go negative)

  // Close fee on gross return (only if positive, matching PerpEngine)
  let closeFee = 0n;
  if (grossReturn > 0n) {
    closeFee = (grossReturn * CLOSE_FEE_BPS) / 10000n;
  }

  const netReturn = grossReturn > 0n ? grossReturn - closeFee : grossReturn;

  // *** BALANCE LEDGER: unlock margin and settle PnL ***
  // Unlock the margin that was locked when position was opened
  balances.unlockMargin(intent.user, position.margin);
  // Deduct close fee
  if (closeFee > 0n) {
    balances.deductFee(intent.user, closeFee);
  }
  // Settle PnL
  if (pnl > 0n) {
    balances.creditPnl(intent.user, pnl);
  } else if (pnl < 0n) {
    balances.debitPnl(intent.user, -pnl); // debitPnl expects positive amount
  }

  // Close position
  positions.closePosition(position.id);

  console.log(`✅ Position closed: ${position.id} | PnL: ${pnl.toString()} | Fee: ${closeFee.toString()} | Net: ${netReturn.toString()}`);

  return {
    success: true,
    positionId: position.id,
    executionPrice: currentPrice,
    pnl,
    fee: closeFee,
  };
}

/**
 * Check and execute liquidations
 * Matches PerpEngine.sol liquidate():
 *   - penalty = collateral * liquidationFeeBps / 10000
 *   - Split: 70% to liquidator, 30% to treasury (logged here, no real transfer)
 *   - Remaining collateral after penalty is absorbed by pool
 */
export async function checkLiquidations(): Promise<string[]> {
  const allPositions = positions.getAllPositions();
  const liquidated: string[] = [];

  for (const pos of allPositions) {
    const currentPrice = getPrice(pos.asset);
    
    if (positions.isLiquidatable(pos, currentPrice)) {
      console.log(`⚠️ Liquidating position: ${pos.id}`);
      
      // Calculate liquidation penalty (matching PerpEngine)
      const penalty = (pos.margin * LIQUIDATION_FEE_BPS) / 10000n;
      const liquidatorReward = (penalty * 70n) / 100n;
      const treasuryReward = penalty - liquidatorReward;
      const pnl = positions.calculatePnL(pos, currentPrice);
      
      // *** BALANCE LEDGER: liquidation wipes the user's locked margin ***
      // Unlock margin, deduct penalty, absorb remaining loss
      balances.unlockMargin(pos.user, pos.margin);
      balances.deductFee(pos.user, penalty);
      if (pnl < 0n) {
        balances.debitPnl(pos.user, -pnl);
      }

      // Close the position
      positions.closePosition(pos.id);
      
      liquidated.push(pos.id);
      console.log(
        `💀 Position liquidated: ${pos.id} | User: ${pos.user}` +
        ` | PnL: ${pnl.toString()}` +
        ` | Penalty: ${penalty.toString()} (liquidator: ${liquidatorReward.toString()}, treasury: ${treasuryReward.toString()})`
      );
    }
  }

  return liquidated;
}

/**
 * Get summary of all positions for an asset
 */
export function getAssetSummary(asset: Asset): {
  totalLong: bigint;
  totalShort: bigint;
  netExposure: bigint;
  positionCount: number;
} {
  const exposure = positions.getNetExposure();
  const assetExposure = exposure[asset];

  return {
    totalLong: assetExposure.long,
    totalShort: assetExposure.short,
    netExposure: assetExposure.long - assetExposure.short,
    positionCount: positions.getAllPositions().filter(p => p.asset === asset).length,
  };
}
