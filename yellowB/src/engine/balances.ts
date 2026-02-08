/**
 * Per-User Balance Ledger
 * 
 * Tracks deposits and available balances for each user independently.
 * Users must deposit funds before they can trade.
 *
 * Balance model:
 *   deposit(user, amount)   → increases user's balance
 *   lock(user, amount)      → moves funds from free → locked (when opening a position)
 *   unlock(user, amount)    → moves funds from locked → free (when closing a position)
 *   credit(user, amount)    → adds to free balance (PnL gain on close)
 *   debit(user, amount)     → subtracts from free balance (PnL loss on close)
 *   deductFee(user, amount) → subtracts fee from free balance
 *
 * Invariant: freeBalance + lockedBalance = totalDeposited - totalFees - totalLosses + totalGains
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LEDGER_PATH = path.join(__dirname, "../../data/balances.json");

interface UserBalance {
  /** Total deposited (lifetime) */
  totalDeposited: bigint;
  /** Currently available (not locked in positions) */
  freeBalance: bigint;
  /** Currently locked in open positions */
  lockedBalance: bigint;
  /** Total fees paid (lifetime) */
  totalFees: bigint;
  /** Total realized PnL (lifetime, can be negative) */
  totalRealizedPnl: bigint;
  lastUpdate: number;
}

interface UserBalanceJSON {
  totalDeposited: string;
  freeBalance: string;
  lockedBalance: string;
  totalFees: string;
  totalRealizedPnl: string;
  lastUpdate: number;
}

interface LedgerDB {
  balances: Record<string, UserBalanceJSON>;
  lastUpdate: number;
}

// ================================================================
// IN-MEMORY STATE
// ================================================================

let balancesCache: Map<string, UserBalance> = new Map();
let initialized = false;

function normalize(addr: string): string {
  return addr.toLowerCase();
}

export function initBalancesDB(): void {
  const dir = path.dirname(LEDGER_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  if (fs.existsSync(LEDGER_PATH)) {
    try {
      const raw = JSON.parse(fs.readFileSync(LEDGER_PATH, "utf-8")) as LedgerDB;
      balancesCache.clear();
      for (const [addr, bj] of Object.entries(raw.balances)) {
        balancesCache.set(normalize(addr), {
          totalDeposited: BigInt(bj.totalDeposited),
          freeBalance: BigInt(bj.freeBalance),
          lockedBalance: BigInt(bj.lockedBalance),
          totalFees: BigInt(bj.totalFees),
          totalRealizedPnl: BigInt(bj.totalRealizedPnl),
          lastUpdate: bj.lastUpdate,
        });
      }
      console.log(`💰 Loaded ${balancesCache.size} user balance(s) from ledger`);
    } catch (e) {
      console.warn("⚠️ Could not load balances ledger, starting fresh");
      balancesCache.clear();
    }
  }

  initialized = true;
}

function ensureInit(): void {
  if (!initialized) initBalancesDB();
}

function saveLedger(): void {
  const data: LedgerDB = {
    balances: {},
    lastUpdate: Date.now(),
  };

  for (const [addr, bal] of balancesCache.entries()) {
    data.balances[addr] = {
      totalDeposited: bal.totalDeposited.toString(),
      freeBalance: bal.freeBalance.toString(),
      lockedBalance: bal.lockedBalance.toString(),
      totalFees: bal.totalFees.toString(),
      totalRealizedPnl: bal.totalRealizedPnl.toString(),
      lastUpdate: bal.lastUpdate,
    };
  }

  fs.writeFileSync(LEDGER_PATH, JSON.stringify(data, null, 2));
}

function getOrCreate(user: string): UserBalance {
  ensureInit();
  const key = normalize(user);
  let bal = balancesCache.get(key);
  if (!bal) {
    bal = {
      totalDeposited: 0n,
      freeBalance: 0n,
      lockedBalance: 0n,
      totalFees: 0n,
      totalRealizedPnl: 0n,
      lastUpdate: Date.now(),
    };
    balancesCache.set(key, bal);
  }
  return bal;
}


/**
 * Deposit funds into a user's balance.
 */
export function deposit(user: string, amount: bigint): void {
  ensureInit();
  if (amount <= 0n) throw new Error("Deposit amount must be positive");

  const bal = getOrCreate(user);
  bal.totalDeposited += amount;
  bal.freeBalance += amount;
  bal.lastUpdate = Date.now();
  saveLedger();

  console.log(`💰 Deposit: ${normalize(user).slice(0, 10)}… +$${(Number(amount) / 1e18).toFixed(4)} → free=$${(Number(bal.freeBalance) / 1e18).toFixed(4)}`);
}

/**
 * Lock margin for a new/increased position.
 * Fails if insufficient free balance.
 */
export function lockMargin(user: string, amount: bigint): void {
  ensureInit();
  if (amount <= 0n) throw new Error("Lock amount must be positive");

  const bal = getOrCreate(user);
  if (bal.freeBalance < amount) {
    throw new Error(
      `Insufficient balance. Required: $${(Number(amount) / 1e18).toFixed(4)}, ` +
      `Available: $${(Number(bal.freeBalance) / 1e18).toFixed(4)}. Deposit funds first.`
    );
  }

  bal.freeBalance -= amount;
  bal.lockedBalance += amount;
  bal.lastUpdate = Date.now();
  saveLedger();

  console.log(`🔒 Lock margin: ${normalize(user).slice(0, 10)}… $${(Number(amount) / 1e18).toFixed(4)} → locked=$${(Number(bal.lockedBalance) / 1e18).toFixed(4)}`);
}

/**
 * Unlock margin when a position is closed or reduced.
 * Returns the margin to the user's free balance.
 */
export function unlockMargin(user: string, amount: bigint): void {
  ensureInit();
  if (amount <= 0n) return; // nothing to unlock

  const bal = getOrCreate(user);
  // Clamp to what's actually locked (defensive)
  const toUnlock = amount > bal.lockedBalance ? bal.lockedBalance : amount;
  bal.lockedBalance -= toUnlock;
  bal.freeBalance += toUnlock;
  bal.lastUpdate = Date.now();
  saveLedger();

  console.log(`🔓 Unlock margin: ${normalize(user).slice(0, 10)}… $${(Number(toUnlock) / 1e18).toFixed(4)}`);
}

/**
 * Credit PnL gains to the user's free balance (positive PnL on close).
 */
export function creditPnl(user: string, amount: bigint): void {
  ensureInit();
  if (amount <= 0n) return;

  const bal = getOrCreate(user);
  bal.freeBalance += amount;
  bal.totalRealizedPnl += amount;
  bal.lastUpdate = Date.now();
  saveLedger();

  console.log(`📈 Credit PnL: ${normalize(user).slice(0, 10)}… +$${(Number(amount) / 1e18).toFixed(4)}`);
}

/**
 * Debit PnL losses from the user's locked margin (negative PnL on close).
 * The loss is absorbed from their locked balance first, then free.
 */
export function debitPnl(user: string, amount: bigint): void {
  ensureInit();
  if (amount <= 0n) return;

  const bal = getOrCreate(user);
  bal.totalRealizedPnl -= amount;

  // Absorb from locked first (this is their position collateral)
  if (bal.lockedBalance >= amount) {
    bal.lockedBalance -= amount;
  } else {
    const remaining = amount - bal.lockedBalance;
    bal.lockedBalance = 0n;
    // Then from free (shouldn't normally happen)
    bal.freeBalance = bal.freeBalance > remaining ? bal.freeBalance - remaining : 0n;
  }

  bal.lastUpdate = Date.now();
  saveLedger();

  console.log(`📉 Debit PnL: ${normalize(user).slice(0, 10)}… -$${(Number(amount) / 1e18).toFixed(4)}`);
}

/**
 * Deduct a fee from the user's locked margin (fees are taken from collateral).
 */
export function deductFee(user: string, amount: bigint): void {
  ensureInit();
  if (amount <= 0n) return;

  const bal = getOrCreate(user);
  bal.totalFees += amount;

  // Fee comes from locked margin (position collateral)
  if (bal.lockedBalance >= amount) {
    bal.lockedBalance -= amount;
  } else {
    // Fallback: take from free balance
    const remaining = amount - bal.lockedBalance;
    bal.lockedBalance = 0n;
    bal.freeBalance = bal.freeBalance > remaining ? bal.freeBalance - remaining : 0n;
  }

  bal.lastUpdate = Date.now();
  saveLedger();
}

/**
 * Check if user has enough free balance to open a position.
 */
export function canAfford(user: string, amount: bigint): boolean {
  ensureInit();
  const bal = getOrCreate(user);
  return bal.freeBalance >= amount;
}

/**
 * Get a user's full balance info.
 */
export function getBalance(user: string): {
  totalDeposited: bigint;
  freeBalance: bigint;
  lockedBalance: bigint;
  totalFees: bigint;
  totalRealizedPnl: bigint;
} {
  ensureInit();
  const bal = getOrCreate(user);
  return {
    totalDeposited: bal.totalDeposited,
    freeBalance: bal.freeBalance,
    lockedBalance: bal.lockedBalance,
    totalFees: bal.totalFees,
    totalRealizedPnl: bal.totalRealizedPnl,
  };
}

/**
 * Get all user balances (for admin/debug).
 */
export function getAllBalances(): Record<string, {
  totalDeposited: bigint;
  freeBalance: bigint;
  lockedBalance: bigint;
}> {
  ensureInit();
  const result: Record<string, { totalDeposited: bigint; freeBalance: bigint; lockedBalance: bigint }> = {};
  for (const [addr, bal] of balancesCache.entries()) {
    result[addr] = {
      totalDeposited: bal.totalDeposited,
      freeBalance: bal.freeBalance,
      lockedBalance: bal.lockedBalance,
    };
  }
  return result;
}

/**
 * Withdraw free balance.
 * In production this should trigger an on-chain transfer.
 */
export function withdraw(user: string, amount: bigint): void {
  ensureInit();
  if (amount <= 0n) throw new Error("Withdraw amount must be positive");

  const bal = getOrCreate(user);
  if (bal.freeBalance < amount) {
    throw new Error(
      `Cannot withdraw $${(Number(amount) / 1e18).toFixed(4)} — only $${(Number(bal.freeBalance) / 1e18).toFixed(4)} available`
    );
  }

  bal.freeBalance -= amount;
  bal.lastUpdate = Date.now();
  saveLedger();

  console.log(`💸 Withdraw: ${normalize(user).slice(0, 10)}… -$${(Number(amount) / 1e18).toFixed(4)}`);
}
