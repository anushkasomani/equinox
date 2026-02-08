import express from "express";
import cors from "cors";
import "dotenv/config";
import { createPublicClient, http, parseAbiItem, type Hex } from "viem";
import { sepolia } from "viem/chains";

import { initYellowClient, getYellowClient } from "./client.js";
import { initPositionsDB, rehydrateFromClearNode, getPosition, getUserPositions, getAllPositions, getNetExposure, getTotalMargin, getUserTotalMargin, getOtherUsersMargin, getMarginByUser, calculatePnL, calculateGlobalNetDelta } from "./engine/positions.js";
import { executeTrade, getPrice, setPrice, checkLiquidations, getAssetSummary } from "./engine/trading.js";
import { settleBatch, startSettlementLoop, stopSettlementLoop, getSettlementStats, getLastSettlement, updateSpotPrice, getSpotPrice, getLastFundingSnapshots } from "./engine/settlement.js";
import { initOracle, stopOracle, forceRefresh as forceOracleRefresh, getAllOraclePrices } from "./engine/oracle.js";
import * as balanceLedger from "./engine/balances.js";
import { Asset, TradeIntent, ASSET_NAMES, PsiXAppState, serializeAppState, positionToAppEntry } from "./types.js";

const app = express();
const PORT = process.env.PORT || 3001;
const RPC_URL = process.env.ALCHEMY_RPC_URL || "";
const BACKEND_WALLET = "0x072Ecc90fA0Ac2292e760a57304A87Ad6c32bc89".toLowerCase();
const USDC_ADDRESS  = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238".toLowerCase();
const USDC_DECIMALS = 6; 
const processedTxHashes = new Set<string>();


const viemPublic = createPublicClient({
  chain: sepolia,
  transport: http(RPC_URL),
});


async function verifyUsdcTransfer(txHash: Hex): Promise<{
  from: string;
  to: string;
  amount: bigint; 
}> {
  const receipt = await viemPublic.getTransactionReceipt({ hash: txHash });
  if (!receipt) throw new Error("Transaction not found on chain");
  if (receipt.status !== "success") throw new Error("Transaction reverted");
  const transferEvent = parseAbiItem(
    "event Transfer(address indexed from, address indexed to, uint256 value)"
  );

  let matchedLog: { from: string; to: string; amount: bigint } | null = null;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== USDC_ADDRESS) continue;

    try {
      const from = ("0x" + (log.topics[1] || "").slice(26)).toLowerCase();
      const to   = ("0x" + (log.topics[2] || "").slice(26)).toLowerCase();
      const value = BigInt(log.data);

      if (to === BACKEND_WALLET && value > 0n) {
        matchedLog = { from, to, amount: value };
        break;
      }
    } catch {
      continue;
    }
  }

  if (!matchedLog) {
    throw new Error("No USDC transfer to backend wallet found in this transaction");
  }

  return matchedLog;
}

app.use(cors());
app.use(express.json());

// ------------------------------------------------------------
// Request logging (noisy for polling-heavy UIs)
// Toggle with REQUEST_LOGGING=true|false
// Default: false
// ------------------------------------------------------------
const REQUEST_LOGGING = (process.env.REQUEST_LOGGING || "false").toLowerCase() === "true";

if (REQUEST_LOGGING) {
  app.use((req, _res, next) => {
    console.log(`📡 ${req.method} ${req.path}`);
    next();
  });
}


async function marginGuard(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
): Promise<void> {
  const { margin, action, user } = req.body || {};
  const effectiveAction = action || req.path.split("/").pop(); 
  if (effectiveAction !== "open" && effectiveAction !== "increase") {
    return next();
  }

  const requiredMargin = BigInt(margin || 0);
  if (requiredMargin <= 0n) {
    return next(); 
  }

  if (!user) {
    res.status(400).json({ error: "Missing 'user' address — required for margin check" });
    return;
  }

  try {
    const bal = balanceLedger.getBalance(user);
    if (bal.freeBalance < requiredMargin) {
      res.status(403).json({
        error: "Insufficient balance. Deposit funds before trading.",
        user,
        required: requiredMargin.toString(),
        freeBalance: bal.freeBalance.toString(),
        lockedBalance: bal.lockedBalance.toString(),
        totalDeposited: bal.totalDeposited.toString(),
        hint: "Use POST /yellow/deposit to add funds to your account",
      });
      return;
    }

    console.log(
      `✅ Margin guard passed [${user.slice(0,8)}…] — ` +
      `required: $${(Number(requiredMargin) / 1e18).toFixed(4)}, ` +
      `free: $${(Number(bal.freeBalance) / 1e18).toFixed(4)}`
    );
    return next();
  } catch (e: any) {
    res.status(500).json({ error: `Margin check failed: ${e.message}` });
    return;
  }
}

// Apply margin guard to trade routes that need margin
app.use("/trade/open", marginGuard);
app.use("/trade/increase", marginGuard);


app.get("/ping", (req, res) => {
  res.json({
    status: "ok",
    service: "hackm-yellow-backend",
    timestamp: new Date().toISOString(),
  });
});

app.get("/status", async (req, res) => {
  const yellowClient = getYellowClient();
  
  res.json({
    yellow: {
      connected: yellowClient?.isConnected() || false,
      channelId: yellowClient?.getChannelId() || null,
      address: yellowClient?.getAddress() || null,
    },
    positions: {
      total: getAllPositions().length,
      totalMargin: getTotalMargin().toString(),
    },
    prices: {
      TSLA: getPrice(Asset.TSLA).toString(),
      AAPL: getPrice(Asset.AAPL).toString(),
      ETH: getPrice(Asset.ETH).toString(),
      BTC: getPrice(Asset.BTC).toString(),
    },
  });
});

// ============================================================
// YELLOW NETWORK
// ============================================================

app.get("/yellow/status", async (req, res) => {
  const client = getYellowClient();
  
  if (!client) {
    return res.json({ connected: false, message: "Yellow client not initialized" });
  }

  try {
    const balances = await client.getBalances();
    res.json({
      connected: client.isConnected(),
      address: client.getAddress(),
      channelId: client.getChannelId(),
      balances,
    });
  } catch (e: any) {
    res.json({
      connected: client.isConnected(),
      error: e.message,
    });
  }
});

app.get("/yellow/channels", async (req, res) => {
  const client = getYellowClient();
  
  if (!client || !client.isConnected()) {
    return res.status(503).json({ error: "Yellow client not connected" });
  }

  try {
    const channels = await client.getChannels();
    res.json({
      channels: channels.map((c) => ({
        channelId: c.channelId,
        status: c.status,
        amount: c.amount.toString(),
      })),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Ensure an active Yellow channel exists (reuse open one or create)
 * POST /yellow/ensure-channel
 */
app.post("/yellow/ensure-channel", async (req, res) => {
  const client = getYellowClient();

  if (!client || !client.isConnected()) {
    return res.status(503).json({ error: "Yellow client not connected", channelId: null });
  }

  try {
    const channelId = await client.ensureChannel();
    res.json({ channelId });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || String(e), channelId: client.getChannelId() });
  }
});

/**
 * Publish current net exposure snapshot to Yellow via submit_app_state.
 * Builds a full PsiXAppState, signs it, sends over WS.
 * POST /yellow/publish-exposure
 */
app.post("/yellow/publish-exposure", async (req, res) => {
  const client = getYellowClient();

  if (!client || !client.isConnected()) {
    return res.status(503).json({ error: "Yellow client not connected" });
  }

  try {
    const allPositions = getAllPositions();
    const globalNetDelta = calculateGlobalNetDelta();

    const appState: PsiXAppState = {
      version: client.getAppStateVersion() + 1,
      timestamp: Date.now(),
      positions: allPositions.map(positionToAppEntry),
      globalNetDelta,
      totalMarginLocked: getTotalMargin().toString(),
      positionCount: allPositions.length,
    };

    const sessionData = serializeAppState(appState);
    const result = await client.submitAppState(sessionData);
    res.json({
      ok: true,
      appSessionId: result.appSessionId,
      version: result.version,
      positionCount: appState.positionCount,
      totalMarginLocked: appState.totalMarginLocked,
    });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

/**
 * Debug: list app sessions for our appDefinition
 * GET /yellow/app-sessions
 */
app.get("/yellow/app-sessions", async (req, res) => {
  const client = getYellowClient();

  if (!client || !client.isConnected()) {
    return res.status(503).json({ error: "Yellow client not connected" });
  }

  try {
    const sessions = await client.getAppSessions();
    res.json({ sessions });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || String(e) });
  }
});

// ============================================================
// YELLOW BALANCE & DEPOSIT
// ============================================================

/**
 * Get user's balance from the local ledger.
 * GET /yellow/balance/:user
 */
app.get("/yellow/balance/:user", async (req, res) => {
  const user = req.params.user.toLowerCase();
  const client = getYellowClient();

  const bal = balanceLedger.getBalance(user);

  res.json({
    totalDeposited: bal.totalDeposited.toString(),
    freeBalance: bal.freeBalance.toString(),
    lockedBalance: bal.lockedBalance.toString(),
    totalFees: bal.totalFees.toString(),
    totalRealizedPnl: bal.totalRealizedPnl.toString(),
    // Legacy field names for frontend compat
    channelBalance: (bal.freeBalance + bal.lockedBalance).toString(),
    userLockedMargin: bal.lockedBalance.toString(),
    freeMargin: bal.freeBalance.toString(),
    yellowConnected: !!(client && client.isConnected()),
  });
});

/**
 * Deposit funds into a user's trading account.
 * POST /yellow/deposit
 * Body: { user: string, txHash: string }
 *
 * The user must have already sent USDC to the backend wallet on Sepolia.
 * This endpoint verifies the on-chain USDC transfer, then credits the ledger.
 *
 * USDC has 6 decimals on Sepolia. We scale to 18 decimals for the internal ledger.
 */
app.post("/yellow/deposit", async (req, res) => {
  const { user, txHash } = req.body || {};
  if (!user || !txHash) {
    return res.status(400).json({ error: "Missing 'user' and/or 'txHash'" });
  }

  // Prevent double-credit
  const txLower = txHash.toLowerCase();
  if (processedTxHashes.has(txLower)) {
    return res.status(409).json({ error: "This transaction has already been processed" });
  }

  try {
    // Verify the on-chain USDC transfer
    console.log(`🔍 Verifying deposit tx: ${txHash}`);
    const transfer = await verifyUsdcTransfer(txHash as Hex);

    // Verify the sender matches the claimed user
    if (transfer.from !== user.toLowerCase()) {
      return res.status(403).json({
        error: "Transaction sender does not match claimed user",
        txFrom: transfer.from,
        claimedUser: user.toLowerCase(),
      });
    }

    // Mark tx as processed
    processedTxHashes.add(txLower);

    // Scale from USDC 6 decimals → internal 18 decimals
    const amount18 = transfer.amount * BigInt(10 ** (18 - USDC_DECIMALS));

    // Credit the user's ledger
    balanceLedger.deposit(user, amount18);
    const bal = balanceLedger.getBalance(user);

    console.log(
      `✅ Deposit verified! User: ${user.slice(0,10)}… | ` +
      `USDC: ${Number(transfer.amount) / 10**USDC_DECIMALS} | ` +
      `Credited: $${(Number(amount18) / 1e18).toFixed(4)} | ` +
      `Tx: ${txHash.slice(0,12)}…`
    );

    res.json({
      success: true,
      txHash,
      usdcAmount: transfer.amount.toString(),
      creditedAmount: amount18.toString(),
      freeBalance: bal.freeBalance.toString(),
      lockedBalance: bal.lockedBalance.toString(),
      totalDeposited: bal.totalDeposited.toString(),
    });
  } catch (e: any) {
    console.error(`❌ Deposit verification failed: ${e.message}`);
    res.status(400).json({ error: e?.message || String(e) });
  }
});

/**
 * Withdraw free balance from a user's account.
 * POST /yellow/withdraw
 * Body: { user: string, amount: string (in 1e18 units) }
 */
app.post("/yellow/withdraw", async (req, res) => {
  const { user, amount } = req.body || {};
  if (!user || !amount) {
    return res.status(400).json({ error: "Missing 'user' and/or 'amount'" });
  }

  try {
    const withdrawAmount = BigInt(amount);
    balanceLedger.withdraw(user, withdrawAmount);
    const bal = balanceLedger.getBalance(user);

    res.json({
      success: true,
      withdrawn: amount,
      freeBalance: bal.freeBalance.toString(),
      lockedBalance: bal.lockedBalance.toString(),
    });
  } catch (e: any) {
    res.status(400).json({ error: e?.message || String(e) });
  }
});

// ============================================================
// TRADING API
// ============================================================

/**
 * Open a new position
 * POST /trade/open
 * Body: { user, asset, sizeUsd, margin, isLong, signature }
 */
app.post("/trade/open", async (req, res) => {
  try {
    const { user, asset, sizeUsd, margin, isLong, maxPrice, minPrice, signature } = req.body;

    if (!user || asset === undefined || !sizeUsd || !margin || isLong === undefined) {
      return res.status(400).json({ error: "Missing required fields: user, asset, sizeUsd, margin, isLong" });
    }

    const intent: TradeIntent = {
      action: "open",
      user,
      asset: Number(asset) as Asset,
      sizeDeltaUsd: BigInt(sizeUsd),
      marginDelta: BigInt(margin),
      isLong: Boolean(isLong),
      maxPrice: maxPrice ? BigInt(maxPrice) : undefined,
      minPrice: minPrice ? BigInt(minPrice) : undefined,
      signature: signature || "",
      timestamp: Date.now(),
    };

    const result = await executeTrade(intent);

    res.json({
      success: result.success,
      positionId: result.positionId,
      executionPrice: result.executionPrice?.toString(),
      fee: result.fee?.toString(),
      error: result.error,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Increase an existing position
 * POST /trade/increase
 */
app.post("/trade/increase", async (req, res) => {
  try {
    const { user, asset, sizeUsd, margin, isLong, signature } = req.body;

    const position = getPosition(user, Number(asset) as Asset, isLong !== undefined ? Boolean(isLong) : undefined);
    if (!position) {
      return res.status(404).json({ error: "Position not found" });
    }

    const intent: TradeIntent = {
      action: "increase",
      user,
      asset: Number(asset) as Asset,
      sizeDeltaUsd: BigInt(sizeUsd),
      marginDelta: BigInt(margin || 0),
      isLong: position.isLong,
      signature: signature || "",
      timestamp: Date.now(),
    };

    const result = await executeTrade(intent);

    res.json({
      success: result.success,
      positionId: result.positionId,
      executionPrice: result.executionPrice?.toString(),
      fee: result.fee?.toString(),
      error: result.error,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Reduce a position
 * POST /trade/reduce
 */
app.post("/trade/reduce", async (req, res) => {
  try {
    const { user, asset, sizeUsd, isLong, signature } = req.body;

    const position = getPosition(user, Number(asset) as Asset, isLong !== undefined ? Boolean(isLong) : undefined);
    if (!position) {
      return res.status(404).json({ error: "Position not found" });
    }

    const intent: TradeIntent = {
      action: "reduce",
      user,
      asset: Number(asset) as Asset,
      sizeDeltaUsd: BigInt(sizeUsd),
      marginDelta: 0n,
      isLong: position.isLong,
      signature: signature || "",
      timestamp: Date.now(),
    };

    const result = await executeTrade(intent);

    res.json({
      success: result.success,
      positionId: result.positionId,
      executionPrice: result.executionPrice?.toString(),
      pnl: result.pnl?.toString(),
      fee: result.fee?.toString(),
      error: result.error,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Close a position entirely
 * POST /trade/close
 */
app.post("/trade/close", async (req, res) => {
  try {
    const { user, asset, isLong, signature } = req.body;

    const position = getPosition(user, Number(asset) as Asset, isLong !== undefined ? Boolean(isLong) : undefined);
    if (!position) {
      return res.status(404).json({ error: "Position not found" });
    }

    const intent: TradeIntent = {
      action: "close",
      user,
      asset: Number(asset) as Asset,
      sizeDeltaUsd: position.sizeUsd,
      marginDelta: 0n,
      isLong: position.isLong,
      signature: signature || "",
      timestamp: Date.now(),
    };

    const result = await executeTrade(intent);

    res.json({
      success: result.success,
      positionId: result.positionId,
      executionPrice: result.executionPrice?.toString(),
      pnl: result.pnl?.toString(),
      fee: result.fee?.toString(),
      error: result.error,
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ============================================================
// POSITIONS API
// ============================================================

/**
 * Get per-user margin info — how much margin a specific user has locked,
 * how much is available for them, and a breakdown of all users.
 * GET /positions/margin/:user
 *
 * ⚠️ MUST be registered BEFORE /positions/:user so Express doesn't
 *    match "margin" as a user address.
 */
app.get("/positions/margin/:user", async (req, res) => {
  const { user } = req.params;

  const thisUserMargin = getUserTotalMargin(user);
  const otherUsersMargin = getOtherUsersMargin(user);
  const totalMarginLocked = getTotalMargin();

  // Get balance from the local ledger
  const bal = balanceLedger.getBalance(user);
  const client = getYellowClient();

  res.json({
    user: user.toLowerCase(),
    yellowConnected: !!(client && client.isConnected()),
    userMarginLocked: thisUserMargin.toString(),
    otherUsersMarginLocked: otherUsersMargin.toString(),
    totalMarginLocked: totalMarginLocked.toString(),
    freeBalance: bal.freeBalance.toString(),
    lockedBalance: bal.lockedBalance.toString(),
    totalDeposited: bal.totalDeposited.toString(),
    availableForUser: bal.freeBalance.toString(),
    userPositionCount: getUserPositions(user).length,
  });
});

/**
 * Get margin breakdown for ALL users
 * GET /positions/margin-breakdown
 *
 * ⚠️ MUST be registered BEFORE /positions/:user
 */
app.get("/positions/margin-breakdown", (req, res) => {
  const breakdown = getMarginByUser();

  // Convert bigints to strings for JSON
  const serialized: Record<string, { marginLocked: string; positionCount: number }> = {};
  for (const [addr, info] of Object.entries(breakdown)) {
    serialized[addr] = {
      marginLocked: info.marginLocked.toString(),
      positionCount: info.positionCount,
    };
  }

  res.json({
    totalMarginLocked: getTotalMargin().toString(),
    users: serialized,
  });
});

/**
 * Get all positions for a user
 * GET /positions/:user
 */
app.get("/positions/:user", (req, res) => {
  const { user } = req.params;
  const userPositions = getUserPositions(user);

  // Add current PnL to each position
  const positionsWithPnl = userPositions.map(pos => {
    const currentPrice = getPrice(pos.asset);
    const pnl = calculatePnL(pos, currentPrice);
    const assetId = pos.asset as Asset;
    
    return {
      id: pos.id,
      user: pos.user,
      asset: assetId,
      assetName: ASSET_NAMES[assetId],
      sizeUsd: pos.sizeUsd.toString(),
      margin: pos.margin.toString(),
      entryPrice: pos.entryPrice.toString(),
      currentPrice: currentPrice.toString(),
      isLong: pos.isLong,
      pnl: pnl.toString(),
      pnlPercent: pos.margin > 0n ? Number(pnl * 10000n / pos.margin) / 100 : 0,
      createdAt: pos.createdAt,
    };
  });

  res.json({ positions: positionsWithPnl });
});

/**
 * Get a specific position
 * GET /position/:user/:asset?isLong=true|false
 */
app.get("/position/:user/:asset", (req, res) => {
  const { user, asset } = req.params;
  const { isLong } = req.query;
  const position = getPosition(user, Number(asset) as Asset, isLong !== undefined ? isLong === "true" : undefined);

  if (!position) {
    return res.status(404).json({ error: "Position not found" });
  }

  const currentPrice = getPrice(position.asset);
  const pnl = calculatePnL(position, currentPrice);

  res.json({
    id: position.id,
    asset: position.asset,
    assetName: ASSET_NAMES[position.asset as Asset],
    sizeUsd: position.sizeUsd.toString(),
    margin: position.margin.toString(),
    entryPrice: position.entryPrice.toString(),
    currentPrice: currentPrice.toString(),
    isLong: position.isLong,
    pnl: pnl.toString(),
    pnlPercent: position.margin > 0n ? Number(pnl * 10000n / position.margin) / 100 : 0,
    createdAt: position.createdAt,
  });
});

// ============================================================
// MARKET DATA
// ============================================================

/**
 * Get prices (from Alpha Vantage oracle)
 * GET /prices
 */
app.get("/prices", (req, res) => {
  const oraclePrices = getAllOraclePrices();
  res.json({
    source: "alpha_vantage",
    [Asset.TSLA]: { asset: "TSLA", price: getPrice(Asset.TSLA).toString() },
    [Asset.AAPL]: { asset: "AAPL", price: getPrice(Asset.AAPL).toString() },
    [Asset.ETH]: { asset: "ETH", price: getPrice(Asset.ETH).toString() },
    [Asset.BTC]: { asset: "BTC", price: getPrice(Asset.BTC).toString() },
  });
});

/**
 * Force-refresh oracle prices
 * POST /prices/refresh
 */
app.post("/prices/refresh", async (req, res) => {
  try {
    await forceOracleRefresh();
    res.json({
      success: true,
      message: "Oracle prices refreshed",
      prices: {
        TSLA: getPrice(Asset.TSLA).toString(),
        AAPL: getPrice(Asset.AAPL).toString(),
        ETH: getPrice(Asset.ETH).toString(),
        BTC: getPrice(Asset.BTC).toString(),
      },
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

/**
 * Set price (for testing)
 * POST /prices/:asset
 */
app.post("/prices/:asset", (req, res) => {
  const { asset } = req.params;
  const { price } = req.body;

  if (!price) {
    return res.status(400).json({ error: "Missing price" });
  }

  setPrice(Number(asset) as Asset, BigInt(price));
  res.json({ success: true, asset, price: price.toString() });
});

/**
 * Get market summary
 * GET /market/:asset
 */
app.get("/market/:asset", (req, res) => {
  const { asset } = req.params;
  const summary = getAssetSummary(Number(asset) as Asset);

  res.json({
    asset: Number(asset),
    assetName: ASSET_NAMES[Number(asset) as Asset],
    price: getPrice(Number(asset) as Asset).toString(),
    totalLong: summary.totalLong.toString(),
    totalShort: summary.totalShort.toString(),
    netExposure: summary.netExposure.toString(),
    positionCount: summary.positionCount,
  });
});

// ============================================================
// ADMIN / OPERATIONS
// ============================================================

/**
 * Trigger liquidation check
 * POST /admin/check-liquidations
 */
app.post("/admin/check-liquidations", async (req, res) => {
  const liquidated = await checkLiquidations();
  res.json({ liquidated, count: liquidated.length });
});

/**
 * Get system exposure
 * GET /admin/exposure
 */
app.get("/admin/exposure", (req, res) => {
  const exposure = getNetExposure();
  const formatted: Record<string, { long: string; short: string; net: string }> = {};

  for (const [asset, data] of Object.entries(exposure)) {
    formatted[ASSET_NAMES[Number(asset) as Asset]] = {
      long: data.long.toString(),
      short: data.short.toString(),
      net: (data.long - data.short).toString(),
    };
  }

  res.json({
    exposure: formatted,
    totalMargin: getTotalMargin().toString(),
    positionCount: getAllPositions().length,
  });
});

/**
 * Get Global Net Delta — the engine's aggregate directional exposure.
 * GET /admin/net-delta
 */
app.get("/admin/net-delta", (req, res) => {
  const delta = calculateGlobalNetDelta();
  const formatted: Record<string, { longUsd: string; shortUsd: string; netUsd: string }> = {};

  for (const asset of [Asset.TSLA, Asset.AAPL, Asset.ETH, Asset.BTC]) {
    formatted[ASSET_NAMES[asset]] = {
      longUsd: delta[asset].longUsd.toString(),
      shortUsd: delta[asset].shortUsd.toString(),
      netUsd: delta[asset].netUsd.toString(),
    };
  }

  res.json({
    globalNetDelta: formatted,
    totalMarginLocked: getTotalMargin().toString(),
    positionCount: getAllPositions().length,
  });
});

// ============================================================
// SETTLEMENT
// ============================================================

/**
 * Trigger a manual settlement batch
 * POST /admin/settle
 */
app.post("/admin/settle", async (req, res) => {
  try {
    const result = await settleBatch();
    // Serialize BigInts for JSON
    const serialized = {
      ...result,
      globalNetDelta: Object.fromEntries(
        Object.entries(result.globalNetDelta).map(([k, v]: [string, any]) => [
          ASSET_NAMES[Number(k) as Asset] || k,
          {
            longUsd: v.longUsd.toString(),
            shortUsd: v.shortUsd.toString(),
            netUsd: v.netUsd.toString(),
          },
        ])
      ),
      fundingPayments: {
        totalFundingCollected: result.fundingPayments.totalFundingCollected.toString(),
        perAsset: Object.fromEntries(
          Object.entries(result.fundingPayments.perAsset).map(([k, v]: [string, any]) => [
            ASSET_NAMES[Number(k) as Asset] || k,
            {
              rate: v.rate,
              longsPaid: v.longsPaid.toString(),
              shortsPaid: v.shortsPaid.toString(),
              positionsAffected: v.positionsAffected,
            },
          ])
        ),
      },
    };
    res.json(serialized);
  } catch (e: any) {
    res.status(500).json({ error: e?.message || String(e) });
  }
});

/**
 * Get settlement stats
 * GET /admin/settlement-stats
 */
app.get("/admin/settlement-stats", (req, res) => {
  const stats = getSettlementStats();
  const last = stats.lastBatch;

  const serializeFunding = (fp: any) => {
    if (!fp) return null;
    return {
      totalFundingCollected: fp.totalFundingCollected?.toString() || "0",
      perAsset: Object.fromEntries(
        Object.entries(fp.perAsset || {}).map(([k, v]: [string, any]) => [
          ASSET_NAMES[Number(k) as Asset] || k,
          {
            rate: v.rate,
            longsPaid: v.longsPaid?.toString() || "0",
            shortsPaid: v.shortsPaid?.toString() || "0",
            positionsAffected: v.positionsAffected,
          },
        ])
      ),
    };
  };

  res.json({
    batchCount: stats.batchCount,
    intervalMs: stats.intervalMs,
    isRunning: stats.isRunning,
    maxFundingRateBps: stats.maxFundingRateBps,
    lastFundingRates: stats.lastFundingRates.map((snap) => ({
      asset: ASSET_NAMES[snap.asset],
      fundingRateBps: snap.fundingRateBps,
      markPrice: snap.markPrice.toString(),
      spotPrice: snap.spotPrice.toString(),
      timestamp: snap.timestamp,
    })),
    lastBatch: last
      ? {
          ...last,
          globalNetDelta: Object.fromEntries(
            Object.entries(last.globalNetDelta).map(([k, v]: [string, any]) => [
              ASSET_NAMES[Number(k) as Asset] || k,
              {
                longUsd: v.longUsd.toString(),
                shortUsd: v.shortUsd.toString(),
                netUsd: v.netUsd.toString(),
              },
            ])
          ),
          fundingPayments: serializeFunding(last.fundingPayments),
        }
      : null,
  });
});

// ============================================================
// FUNDING RATE & SPOT PRICE API
// ============================================================

/**
 * Get current funding rate snapshots (from last settlement)
 * GET /admin/funding-rates
 */
app.get("/admin/funding-rates", (req, res) => {
  const snapshots = getLastFundingSnapshots();
  res.json({
    snapshots: snapshots.map((snap) => ({
      asset: ASSET_NAMES[snap.asset],
      assetId: snap.asset,
      fundingRateBps: snap.fundingRateBps,
      markPrice: snap.markPrice.toString(),
      spotPrice: snap.spotPrice.toString(),
      timestamp: snap.timestamp,
    })),
    note: "Positive rate → longs pay shorts. Negative → shorts pay longs.",
  });
});

/**
 * Get spot prices
 * GET /admin/spot-prices
 */
app.get("/admin/spot-prices", (req, res) => {
  const prices: Record<string, { mark: string; spot: string; spreadBps: number }> = {};
  for (const asset of [Asset.TSLA, Asset.AAPL, Asset.ETH, Asset.BTC]) {
    const mark = getPrice(asset);
    const spot = getSpotPrice(asset);
    const spreadBps = spot > 0n ? Number((mark - spot) * 10000n / spot) : 0;
    prices[ASSET_NAMES[asset]] = {
      mark: mark.toString(),
      spot: spot.toString(),
      spreadBps,
    };
  }
  res.json({ prices });
});

/**
 * Update a spot price (simulates oracle feed)
 * POST /admin/spot-prices/:asset
 * Body: { price: "..." }
 */
app.post("/admin/spot-prices/:asset", (req, res) => {
  const { asset } = req.params;
  const { price } = req.body;

  if (!price) {
    return res.status(400).json({ error: "Missing price" });
  }

  const assetId = Number(asset) as Asset;
  updateSpotPrice(assetId, BigInt(price));
  const mark = getPrice(assetId);
  const spot = BigInt(price);
  const spreadBps = spot > 0n ? Number((mark - spot) * 10000n / spot) : 0;

  res.json({
    success: true,
    asset: ASSET_NAMES[assetId],
    spotPrice: price.toString(),
    markPrice: mark.toString(),
    spreadBps,
    hint: "Next settlement batch will calculate funding rates from this spread.",
  });
});

// ============================================================
// START SERVER
// ============================================================

async function startServer() {
  console.log("\n🚀 Starting psiX Yellow Backend...\n");

  // Initialize positions database from local file first
  initPositionsDB();

  // Initialize per-user balance ledger
  balanceLedger.initBalancesDB();

  // Initialize oracle (fetch real prices from Alpha Vantage)
  try {
    console.log("📈 Initializing price oracle (Alpha Vantage)...");
    await initOracle();
    console.log("✅ Oracle initialized — prices will auto-refresh.\n");
  } catch (e: any) {
    console.warn(`⚠️ Oracle init failed: ${e.message}`);
    console.warn("   Prices may be stale until next refresh.\n");
  }

  // Try to connect to Yellow (non-blocking)
  try {
    console.log("🟡 Connecting to Yellow Network...");
    const client = await initYellowClient();

    // 1. Ensure a payment channel exists
    try {
      await client.ensureChannel();
    } catch (e: any) {
      console.warn(`⚠️ Yellow channel ensure failed: ${e.message}`);
    }

    // 2. Fetch clearnode config (broker address needed for app sessions)
    try {
      await client.getConfig();
    } catch (e: any) {
      console.warn(`⚠️ Yellow config fetch failed: ${e.message}`);
    }

    // 3. Ensure an app session exists for our engine
    try {
      const sessionId = await client.ensureAppSession();
      console.log(`🎯 App session ready: ${sessionId}`);
    } catch (e: any) {
      console.warn(`⚠️ App session setup failed: ${e.message}`);
      console.warn("   Trades will still work — app session created lazily on first state submit.");
    }

    // 4. Re-hydrate positions from ClearNode's last signed state
    try {
      const rehydrated = await rehydrateFromClearNode(client);
      if (rehydrated > 0) {
        console.log(`🔄 Re-hydrated ${rehydrated} position(s) from Yellow ClearNode`);
      }
    } catch (e: any) {
      console.warn(`⚠️ ClearNode re-hydration failed: ${e.message}`);
      console.warn("   Using local DB positions.");
    }

    console.log("✅ Yellow Network connected!\n");
  } catch (e: any) {
    console.warn(`⚠️ Yellow connection failed: ${e.message}`);
    console.warn("   Server will run without Yellow integration.\n");
  }

  // 5. Start the periodic settlement loop (includes funding rate calculation)
  startSettlementLoop();

  // Start Express
  app.listen(PORT, () => {
    console.log(`\n✅ Server running on http://localhost:${PORT}\n`);
    // console.log("📚 Available endpoints:");
    // console.log("   GET  /ping                    - Health check");
    // console.log("   GET  /status                  - System status");
    // console.log("   GET  /yellow/status           - Yellow connection status");
    // console.log("   GET  /yellow/channels         - List Yellow channels");
    // console.log("   POST /yellow/publish-exposure  - Submit app state to Yellow");
    // console.log("");
    // console.log("   POST /trade/open              - Open position  (margin guard enforced)");
    // console.log("   POST /trade/increase          - Increase pos   (margin guard enforced)");
    // console.log("   POST /trade/reduce            - Reduce position");
    // console.log("   POST /trade/close             - Close position");
    // console.log("");
    // console.log("   GET  /positions/:user         - Get user positions");
    // console.log("   GET  /position/:user/:asset   - Get specific position");
    // console.log("   GET  /positions/margin/:user  - Per-user margin info (multi-user)");
    // console.log("   GET  /positions/margin-breakdown - All users margin breakdown");
    // console.log("   GET  /prices                  - Get all prices");
    // console.log("   GET  /market/:asset           - Get market summary");
    // console.log("");
    // console.log("   POST /admin/check-liquidations - Trigger liquidation check");
    // console.log("   GET  /admin/exposure          - Get system exposure");
    // console.log("   GET  /admin/net-delta         - Get global net delta");
    // console.log("   POST /admin/settle            - Trigger manual settlement batch");
    // console.log("   GET  /admin/settlement-stats  - Get settlement loop stats");
    // console.log("   GET  /admin/funding-rates     - Get last funding rate snapshots");
    // console.log("   GET  /admin/spot-prices       - Get mark vs spot prices");
    // console.log("   POST /admin/spot-prices/:asset - Update spot price (oracle sim)");
  });
}

startServer().catch((e) => {
  console.error("❌ Failed to start server:", e);
  process.exit(1);
});

export default app;
