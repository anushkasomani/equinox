'use client'
import React, { useState, useEffect, useCallback } from 'react'
import { useAccount, useWriteContract, useWaitForTransactionReceipt } from 'wagmi'
import { parseUnits } from 'viem'
import MarketChart from '../components/MarketChart'

// ================================================================
// YELLOW BACKEND CONFIG
// ================================================================
const YELLOW_API = process.env.NEXT_PUBLIC_YELLOW_API || 'http://localhost:3001'

// The backend wallet that users send USDC to for deposits
const BACKEND_WALLET = '0x072Ecc90fA0Ac2292e760a57304A87Ad6c32bc89' as `0x${string}`
// Sepolia USDC (6 decimals)
const USDC_ADDRESS = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' as `0x${string}`
const ERC20_ABI = [
  {
    name: 'transfer',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    name: 'approve',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
  {
    name: 'balanceOf',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const

type Asset = 'TSLA' | 'AAPL' | 'ETH' | 'BTC'
type Direction = 'long' | 'short'
type Action = 'open' | 'increase' | 'reduce' | 'close'

const ASSET_ENUM: Record<Asset, number> = { TSLA: 0, AAPL: 1, ETH: 2, BTC: 3 }
const ASSET_NAMES: Record<number, Asset> = { 0: 'TSLA', 1: 'AAPL', 2: 'ETH', 3: 'BTC' }

// Chart symbol mapping (TradingView uses NASDAQ for stocks, BINANCE for crypto)
const CHART_SYMBOL: Record<Asset, string> = {
  TSLA: 'TSLA',
  AAPL: 'AAPL',
  ETH: 'ETH',
  BTC: 'BTC',
}

interface YellowPosition {
  id: string
  user: string
  asset: number
  assetName: string
  sizeUsd: string
  margin: string
  entryPrice: string
  isLong: boolean
  pnl: string
  currentPrice: string
  leverage: string
  createdAt: number
}

interface PriceData {
  asset: string
  price: string
}

// ================================================================
// MAIN PAGE
// ================================================================
export default function TradeYellowPage() {
  const { address, isConnected } = useAccount()
  const { writeContractAsync } = useWriteContract()

  // Trade form state
  const [symbol, setSymbol] = useState<Asset>('TSLA')
  const [direction, setDirection] = useState<Direction>('long')
  const [leverage, setLeverage] = useState('2')
  const [amount, setAmount] = useState('')  // USD amount
  const [isLoading, setIsLoading] = useState(false)
  const [tradeResult, setTradeResult] = useState<string | null>(null)

  // Market data
  const [prices, setPrices] = useState<Record<Asset, number>>({
    TSLA: 0, AAPL: 0, ETH: 0, BTC: 0
  })

  // Positions
  const [positions, setPositions] = useState<YellowPosition[]>([])
  const [positionsLoading, setPositionsLoading] = useState(true)

  // Reduce modal
  const [reduceModalPos, setReduceModalPos] = useState<YellowPosition | null>(null)
  const [reduceAmount, setReduceAmount] = useState('')

  // Yellow channel balance
  const [channelBalance, setChannelBalance] = useState<string>('0')
  const [freeMargin, setFreeMargin] = useState<string>('0')
  const [userLockedMargin, setUserLockedMargin] = useState<string>('0')
  const [yellowConnected, setYellowConnected] = useState(false)
  const [totalDeposited, setTotalDeposited] = useState<string>('0')

  // Deposit form
  const [depositAmount, setDepositAmount] = useState('')
  const [isDepositing, setIsDepositing] = useState(false)

  // ================================================================
  // FETCH PRICES
  // ================================================================
  const fetchPrices = useCallback(async () => {
    try {
      const res = await fetch(`${YELLOW_API}/prices`)
      if (!res.ok) return
      const data = await res.json()
      const newPrices: Record<Asset, number> = { TSLA: 0, AAPL: 0, ETH: 0, BTC: 0 }
      for (const key of Object.keys(data)) {
        if (key === 'source') continue
        const item = data[key] as PriceData
        if (item?.price) {
          const name = item.asset as Asset
          // Price is in 1e18 format — convert to float
          newPrices[name] = Number(BigInt(item.price)) / 1e18
        }
      }
      setPrices(newPrices)
    } catch (e) {
      console.error('Failed to fetch prices:', e)
    }
  }, [])

  // ================================================================
  // FETCH YELLOW CHANNEL BALANCE
  // ================================================================
  const fetchBalance = useCallback(async () => {
    if (!address) return
    try {
      const res = await fetch(`${YELLOW_API}/yellow/balance/${address.toLowerCase()}`)
      if (!res.ok) return
      const data = await res.json()
      setChannelBalance(data.channelBalance || '0')
      setFreeMargin(data.freeMargin || data.freeBalance || '0')
      setUserLockedMargin(data.userLockedMargin || data.lockedBalance || '0')
      setYellowConnected(data.yellowConnected || false)
      setTotalDeposited(data.totalDeposited || '0')
    } catch (e) {
      console.error('Failed to fetch balance:', e)
    }
  }, [address])

  // ================================================================
  // DEPOSIT FUNDS — Real on-chain USDC transfer
  // 1. User sends USDC to backend wallet via ERC20 transfer()
  // 2. Wait for tx confirmation
  // 3. Send txHash to backend → backend verifies on-chain → credits ledger
  // ================================================================
  const handleDeposit = async () => {
    if (!address || !depositAmount || Number(depositAmount) <= 0) return
    setIsDepositing(true)
    setTradeResult(null)
    try {
      // Convert deposit amount to USDC (6 decimals)
      const usdcAmount = parseUnits(depositAmount, 6)

      // Step 1: Send USDC to backend wallet
  setTradeResult('⏳ Sending USDC to Equinox trading contract... (confirm in wallet)')
      const txHash = await writeContractAsync({
        address: USDC_ADDRESS,
        abi: ERC20_ABI,
        functionName: 'transfer',
        args: [BACKEND_WALLET, usdcAmount],
      })

      // Step 2: Wait for confirmation
      setTradeResult(`⏳ Waiting for tx confirmation... ${txHash.slice(0, 12)}…`)

      // Poll for receipt (simple approach)
      let confirmed = false
      for (let i = 0; i < 60; i++) {
        await new Promise(r => setTimeout(r, 3000)) // wait 3s
        try {
          const receiptRes = await fetch(
            `https://eth-sepolia.g.alchemy.com/v2/xZm_3oHYyW9C_DuXQN7mf`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                jsonrpc: '2.0', id: 1,
                method: 'eth_getTransactionReceipt',
                params: [txHash],
              }),
            }
          )
          const receiptData = await receiptRes.json()
          if (receiptData.result && receiptData.result.status === '0x1') {
            confirmed = true
            break
          }
        } catch { /* keep polling */ }
      }

      if (!confirmed) {
        setTradeResult('❌ Transaction not confirmed after 3 minutes')
        return
      }

      // Step 3: Send txHash to backend for verification
      setTradeResult('⏳ Verifying deposit on backend...')
      const res = await fetch(`${YELLOW_API}/yellow/deposit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user: address.toLowerCase(),
          txHash,
        }),
      })
      const data = await res.json()
      if (data.success) {
        const credited = (Number(BigInt(data.creditedAmount)) / 1e18).toFixed(2)
        setTradeResult(`✅ Deposit verified! $${credited} USDC credited to your account. Tx: ${txHash.slice(0, 12)}…`)
        setDepositAmount('')
        fetchBalance()
      } else {
        setTradeResult(`❌ Deposit verification failed: ${data.error}`)
      }
    } catch (e: any) {
      if (e.message?.includes('User rejected')) {
        setTradeResult('❌ Transaction rejected by user')
      } else {
        setTradeResult(`❌ Deposit failed: ${e.shortMessage || e.message}`)
      }
    } finally {
      setIsDepositing(false)
    }
  }

  // ================================================================
  // FETCH POSITIONS
  // ================================================================
  const fetchPositions = useCallback(async () => {
    if (!address) {
      setPositions([])
      setPositionsLoading(false)
      return
    }
    try {
      const res = await fetch(`${YELLOW_API}/positions/${address.toLowerCase()}`)
      if (!res.ok) { setPositions([]); return }
      const data = await res.json()
      const mapped = (data.positions || []).map((p: any) => ({
        ...p,
        assetName: ASSET_NAMES[p.asset] || `Asset ${p.asset}`,
      }))
      setPositions(mapped)
    } catch (e) {
      console.error('Failed to fetch positions:', e)
      setPositions([])
    } finally {
      setPositionsLoading(false)
    }
  }, [address])

  // Auto-refresh
  useEffect(() => {
    fetchPrices()
    fetchPositions()
    fetchBalance()
    const interval = setInterval(() => {
      fetchPrices()
      fetchPositions()
      fetchBalance()
    }, 5000)
    return () => clearInterval(interval)
  }, [fetchPrices, fetchPositions, fetchBalance])

  // ================================================================
  // TRADE CALCULATIONS
  // ================================================================
  const currentPrice = prices[symbol] || 0
  const usdAmount = parseFloat(amount || '0')
  const lev = parseFloat(leverage || '1')
  const positionSize = usdAmount * lev
  const collateralRequired = usdAmount
  const estimatedFee = positionSize * 0.001 // 10 bps open fee
  const liquidationPrice = currentPrice > 0 && lev > 0
    ? direction === 'long'
      ? currentPrice * (1 - 0.9 / lev)
      : currentPrice * (1 + 0.9 / lev)
    : 0

  // Check if user has existing position for this asset in the SAME direction
  const existingPosition = positions.find(
    p => p.assetName === symbol && p.user === address?.toLowerCase() && p.isLong === (direction === 'long')
  )
  // Also check for opposite direction position (for display purposes)
  const oppositePosition = positions.find(
    p => p.assetName === symbol && p.user === address?.toLowerCase() && p.isLong !== (direction === 'long')
  )

  // ================================================================
  // SUBMIT TRADE
  // ================================================================
  const handleTrade = async () => {
    if (!isConnected || !address) {
      setTradeResult('❌ Please connect your wallet first')
      return
    }
    if (usdAmount <= 0) {
      setTradeResult('❌ Enter a valid amount')
      return
    }

    setIsLoading(true)
    setTradeResult(null)

    try {
      // Determine action — existingPosition already matches same direction
      let action: Action = 'open'
      if (existingPosition) {
        action = 'increase'
      }

      // Size and margin in 1e18 format (matching Yellow backend)
      const sizeUsd18 = BigInt(Math.round(positionSize * 1e6)) * BigInt(1e12) // → 1e18
      const margin18 = BigInt(Math.round(collateralRequired * 1e6)) * BigInt(1e12)

      const body: any = {
        user: address.toLowerCase(),
        asset: ASSET_ENUM[symbol],
        sizeUsd: sizeUsd18.toString(),
        margin: margin18.toString(),
        isLong: direction === 'long',
      }

      const res = await fetch(`${YELLOW_API}/trade/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })

      const data = await res.json()
      if (data.success) {
        const feeStr = data.fee ? ` | Fee: $${(Number(BigInt(data.fee)) / 1e18).toFixed(4)}` : ''
        setTradeResult(`✅ ${action.toUpperCase()} successful! Position: ${data.positionId}${feeStr}`)
        setAmount('')
        fetchPositions()
        fetchBalance()
      } else {
        setTradeResult(`❌ ${data.error}`)
      }
    } catch (e: any) {
      setTradeResult(`❌ ${e.message}`)
    } finally {
      setIsLoading(false)
    }
  }

  // ================================================================
  // CLOSE POSITION
  // ================================================================
  const handleClose = async (pos: YellowPosition) => {
    const userAddr = pos.user || address
    if (!userAddr) {
      setTradeResult('❌ Cannot close: connect wallet or position missing user address.');
      return;
    }
    setIsLoading(true)
    setTradeResult(null)
    try {
      const res = await fetch(`${YELLOW_API}/trade/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user: userAddr.toLowerCase(),
          asset: pos.asset,
          isLong: pos.isLong,
        }),
      })
      const data = await res.json()
      console.log("close data ", data)
      if (data.success) {
        const pnlStr = data.pnl ? ` | PnL: $${(Number(BigInt(data.pnl)) / 1e18).toFixed(4)}` : ''
        const feeStr = data.fee ? ` | Fee: $${(Number(BigInt(data.fee)) / 1e18).toFixed(4)}` : ''
        setTradeResult(`✅ Position closed!${pnlStr}${feeStr}`)
        fetchPositions()
        fetchBalance()
      } else {
        setTradeResult(`❌ ${data.error}`)
      }
    } catch (e: any) {
      setTradeResult(`❌ ${e.message}`)
    } finally {
      setIsLoading(false)
    }
  }

  // ================================================================
  // REDUCE POSITION
  // ================================================================
  const handleReduce = async () => {
    if (!reduceModalPos || !reduceAmount) return
    const userAddr = reduceModalPos.user || address
    if (!userAddr) {
      setTradeResult('❌ Cannot reduce: connect wallet or position missing user address.');
      return;
    }
    setIsLoading(true)
    setTradeResult(null)
    try {
      const reduceUsd = parseFloat(reduceAmount)
      const sizeUsd18 = BigInt(Math.round(reduceUsd * 1e6)) * BigInt(1e12)

      const res = await fetch(`${YELLOW_API}/trade/reduce`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user: userAddr.toLowerCase(),
          asset: reduceModalPos.asset,
          sizeUsd: sizeUsd18.toString(),
          isLong: reduceModalPos.isLong,
        }),
      })
      const data = await res.json()
      if (data.success) {
        const pnlStr = data.pnl ? ` | PnL: $${(Number(BigInt(data.pnl)) / 1e18).toFixed(4)}` : ''
        const feeStr = data.fee ? ` | Fee: $${(Number(BigInt(data.fee)) / 1e18).toFixed(4)}` : ''
        setTradeResult(`✅ Position reduced!${pnlStr}${feeStr}`)
        setReduceModalPos(null)
        setReduceAmount('')
        fetchPositions()
        fetchBalance()
      } else {
        setTradeResult(`❌ ${data.error}`)
      }
    } catch (e: any) {
      setTradeResult(`❌ ${e.message}`)
    } finally {
      setIsLoading(false)
    }
  }

  // ================================================================
  // FORMAT HELPERS
  // ================================================================
  const fmt = (val: string | number, decimals = 2) => {
    const n = typeof val === 'string' ? Number(BigInt(val)) / 1e18 : val
    return n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })
  }

  const fmtUsd = (val: string) => `$${fmt(val)}`

  // ================================================================
  // RENDER
  // ================================================================
  return (
    <div className="page-bg min-h-screen font-sans">
      <div className="relative z-10 w-full max-w-7xl mx-auto px-4 sm:px-6 py-6 space-y-6">
        {/* Header */}
        <div className="card-elevated rounded-2xl overflow-hidden">
          <div className="px-4 sm:px-6 py-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight">
                  Trade <span className="text-amber-400">⚡</span> Yellow
                </h1>
                <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-500/15 text-amber-400 border border-amber-500/25">
                  State Channel
                </span>
              </div>
              <div className="flex items-center gap-4 text-sm">
                <span className="flex items-center gap-1.5 text-[var(--text-muted)]">
                  <span className="w-2 h-2 bg-amber-400 rounded-full animate-pulse" />
                  Yellow Network
                </span>
                <span className="flex items-center gap-1.5 text-[var(--text-muted)]">
                  <span className="w-2 h-2 bg-emerald-500 rounded-full" />
                  Sepolia
                </span>
              </div>
            </div>
            <div className="flex flex-wrap gap-4 mt-3 text-xs text-[var(--text-subtle)]">
              <span>⚡ Instant execution</span>
              <span>🔒 State channel</span>
              <span>💰 Same fees as on-chain</span>
              <span>📊 Oracle prices</span>
            </div>
          </div>
        </div>

        {/* Yellow Account Balance Panel */}
        {isConnected && (
          <div className="card-elevated rounded-2xl p-4 sm:p-5">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-sm font-semibold text-amber-400">Trading Account</h3>
              <div className={`flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full border ${
                yellowConnected
                  ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-400'
                  : 'bg-red-500/15 border-red-500/30 text-red-400'
              }`}>
                <div className={`w-1.5 h-1.5 rounded-full ${yellowConnected ? 'bg-green-400' : 'bg-red-400'}`} />
                {yellowConnected ? 'Yellow Connected' : 'Yellow Disconnected'}
              </div>
            </div>

            <div className="flex items-center gap-6 mb-3">
              <div>
                <span className="text-xs text-slate-400 block">Total Deposited</span>
                <span className="text-lg font-bold text-white font-mono">
                  ${(Number(BigInt(totalDeposited || '0')) / 1e18).toFixed(2)}
                </span>
              </div>
              <div className="h-8 w-px bg-white/10" />
              <div>
                <span className="text-xs text-slate-400 block">Locked in Positions</span>
                <span className="text-lg font-bold text-amber-400 font-mono">
                  ${(Number(BigInt(userLockedMargin || '0')) / 1e18).toFixed(2)}
                </span>
              </div>
              <div className="h-8 w-px bg-white/10" />
              <div>
                <span className="text-xs text-slate-400 block">Free Balance</span>
                <span className="text-lg font-bold text-emerald-400 font-mono">
                  ${(Number(BigInt(freeMargin || '0')) / 1e18).toFixed(2)}
                </span>
              </div>
            </div>

            {/* Deposit form — real USDC transfer */}
            <div className="pt-3 border-t border-white/10">
              <div className="text-xs text-slate-400 mb-2">
                Deposit USDC (Sepolia) — sends real USDC to the Equinox backend wallet
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  placeholder="USDC amount (e.g. 10)"
                  value={depositAmount}
                  onChange={(e) => setDepositAmount(e.target.value)}
                  className="flex-1 bg-[var(--surface)] border border-[var(--border)] rounded-lg px-3 py-2 text-sm text-white placeholder-[var(--text-subtle)] focus:outline-none focus:ring-2 focus:ring-amber-500/40 focus:border-amber-500/40"
                />
                <button
                  onClick={handleDeposit}
                  disabled={isDepositing || !depositAmount || Number(depositAmount) <= 0}
                  className="px-4 py-2 rounded-lg text-sm font-semibold bg-amber-500 text-black hover:bg-amber-400 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                >
                  {isDepositing ? '⏳ Processing...' : '💳 Deposit USDC'}
                </button>
              </div>
            </div>

            {Number(BigInt(totalDeposited || '0')) === 0 && (
              <div className="mt-3 p-3 bg-amber-500/10 border border-amber-500/25 rounded-xl text-xs text-amber-400">
                ⚠️ <strong>No funds deposited.</strong> You need Sepolia USDC to trade.
                Enter an amount and click Deposit — your wallet will prompt you to sign a real USDC transfer.
              </div>
            )}
          </div>
        )}

        {/* Toast / Result message */}
        {tradeResult && (
          <div className={`p-3 rounded-xl text-sm font-medium border ${
            tradeResult.startsWith('✅')
              ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-400'
              : tradeResult.startsWith('⏳')
              ? 'bg-blue-500/10 border-blue-500/25 text-blue-400'
              : 'bg-red-500/10 border-red-500/25 text-red-400'
          }`}>
            {tradeResult}
            <button onClick={() => setTradeResult(null)} className="ml-3 text-white/50 hover:text-white">✕</button>
          </div>
        )}

        {/* Main layout: Chart + Trade Form */}
        <div className="grid grid-cols-1 xl:grid-cols-4 gap-6">
          {/* Chart */}
          <div className="xl:col-span-3">
            <MarketChart symbol={CHART_SYMBOL[symbol]} />
          </div>

          {/* Trade Form */}
          <div className="xl:col-span-1">
            <div className="card-elevated rounded-2xl overflow-hidden">
              <div className="p-4 border-b border-[var(--border)] bg-[var(--surface)]">
                <h2 className="text-lg font-semibold text-amber-400 tracking-tight flex items-center gap-2">
                  ⚡ Yellow Trade
                </h2>
              </div>
              <div className="p-5 space-y-5">
                {/* Direction Toggle */}
                <div className="flex bg-[#232329]/80 rounded-lg p-1">
                  {(['long', 'short'] as Direction[]).map((d) => (
                    <button
                      key={d}
                      onClick={() => setDirection(d)}
                      className={`flex-1 px-4 py-2 text-sm font-medium rounded-md transition-all duration-200 ${
                        direction === d
                          ? d === 'long'
                            ? 'bg-green-500 text-white shadow-lg'
                            : 'bg-red-500 text-white shadow-lg'
                          : 'text-slate-400 hover:text-slate-200 hover:bg-slate-700'
                      }`}
                    >
                      {d.toUpperCase()}
                    </button>
                  ))}
                </div>

                {/* Asset Selector — 4 assets */}
                <div>
                  <label className="block text-sm font-medium text-slate-300 mb-2">Market</label>
                  <div className="grid grid-cols-4 gap-1 bg-[#232329]/80 rounded-lg p-1">
                    {(['TSLA', 'AAPL', 'ETH', 'BTC'] as Asset[]).map((a) => (
                      <button
                        key={a}
                        onClick={() => setSymbol(a)}
                        className={`px-2 py-1.5 text-xs font-medium rounded-md transition-all ${
                          symbol === a
                            ? 'bg-amber-500/20 text-amber-400 border border-amber-500/30'
                            : 'text-[var(--text-muted)] hover:text-white hover:bg-white/5'
                        }`}
                      >
                        {a}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Price Display */}
                <div className="flex items-center justify-between p-2 bg-[#232329]/60 rounded-lg">
                  <span className="text-xs text-slate-400">Oracle Price</span>
                  <span className="text-sm font-mono text-white">
                    ${currentPrice > 0 ? currentPrice.toLocaleString('en-US', { maximumFractionDigits: 2 }) : '—'}
                  </span>
                </div>

                {/* Amount Input (USD collateral) */}
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="text-sm font-medium text-slate-300">Collateral (USD)</label>
                    <span className="text-xs text-slate-400">Position: ${positionSize.toFixed(2)}</span>
                  </div>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-800 border border-white/10 rounded-lg text-white text-sm focus:border-yellow-500/50 focus:outline-none"
                    placeholder="100"
                  />
                </div>

                {/* Leverage Slider */}
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="text-sm font-medium text-slate-300">Leverage</label>
                    <span className="text-sm text-yellow-400 font-medium">{leverage}x</span>
                  </div>
                  <input
                    type="range"
                    min="1"
                    max="10"
                    step="1"
                    value={leverage}
                    onChange={(e) => setLeverage(e.target.value)}
                    className="w-full h-2 bg-slate-700 rounded-lg appearance-none cursor-pointer accent-yellow-500"
                  />
                  <div className="flex justify-between text-xs text-slate-500 mt-1">
                    <span>1x</span><span>5x</span><span>10x</span>
                  </div>
                </div>

                {/* Trade Preview */}
                <div className="rounded-lg p-3 bg-[#232329]/40 space-y-2 border border-white/5">
                  <div className="flex justify-between text-sm">
                    <span className="text-slate-400">Entry Price</span>
                    <span className="text-white">${currentPrice.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-sm">
                    <span className="text-slate-400">Position Size</span>
                    <span className="text-white">${positionSize.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-sm">
                    <span className="text-slate-400">Collateral</span>
                    <span className="text-yellow-400">${collateralRequired.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between text-sm">
                    <span className="text-slate-400">Open Fee (10 bps)</span>
                    <span className="text-white">${estimatedFee.toFixed(4)}</span>
                  </div>
                  <div className="flex justify-between text-sm">
                    <span className="text-slate-400">Liq. Price</span>
                    <span className="text-red-400">${liquidationPrice.toFixed(2)}</span>
                  </div>
                  {existingPosition && (
                    <div className="flex justify-between text-sm pt-1 border-t border-white/5">
                      <span className="text-amber-400">Existing {direction === 'long' ? 'LONG' : 'SHORT'}</span>
                      <span className="text-amber-400">${fmt(existingPosition.sizeUsd)} (will increase)</span>
                    </div>
                  )}
                  {oppositePosition && (
                    <div className="flex justify-between text-sm pt-1 border-t border-white/5">
                      <span className="text-blue-400">Open {oppositePosition.isLong ? 'LONG' : 'SHORT'}</span>
                      <span className="text-blue-400">${fmt(oppositePosition.sizeUsd)}</span>
                    </div>
                  )}
                </div>

                {/* Submit Button */}
                <button
                  onClick={handleTrade}
                  disabled={isLoading || usdAmount <= 0 || !isConnected}
                  className={`w-full py-3 rounded-lg font-medium text-sm transition-all duration-200 ${
                    isLoading || usdAmount <= 0 || !isConnected
                      ? 'bg-slate-800 text-slate-500 cursor-not-allowed'
                      : direction === 'long'
                      ? 'bg-green-500 text-white hover:bg-green-600 shadow-lg shadow-green-500/20'
                      : 'bg-red-500 text-white hover:bg-red-600 shadow-lg shadow-red-500/20'
                  }`}
                >
                  {isLoading ? (
                    <span className="flex items-center justify-center gap-2">
                      <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      Processing...
                    </span>
                  ) : !isConnected
                    ? 'Connect Wallet'
                    : `${direction === 'long' ? '🟢 Long' : '🔴 Short'} ${symbol}`
                  }
                </button>

                {/* Info */}
                <div className="p-3 bg-yellow-900/15 border border-yellow-800/30 rounded-lg text-xs text-yellow-400/80 flex gap-2">
                  <span>⚡</span>
                  <p>Trades execute instantly via Yellow state channels. Settlement happens periodically on-chain.</p>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Positions Table */}
        <div className="bg-white/5 border border-white/10 rounded-2xl p-6 backdrop-blur-md">
          <div className="flex items-center justify-between mb-6">
            <h2 className="text-xl font-semibold text-yellow-400 flex items-center gap-2">
              ⚡ Yellow Positions
            </h2>
            <button
              onClick={fetchPositions}
              className="text-xs text-slate-400 hover:text-white px-3 py-1 border border-white/10 rounded-lg"
            >
              Refresh
            </button>
          </div>

          {positionsLoading ? (
            <div className="text-slate-400 text-center py-8">Loading positions...</div>
          ) : !isConnected ? (
            <div className="text-slate-500 text-center py-8">Connect wallet to see positions</div>
          ) : positions.length === 0 ? (
            <div className="text-center py-12">
              <div className="text-slate-500 text-lg mb-2">No open positions</div>
              <div className="text-slate-600 text-sm">Open your first Yellow trade above</div>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-white/10">
                    <th className="text-left py-3 px-4 text-sm font-medium text-slate-400">Asset</th>
                    <th className="text-left py-3 px-4 text-sm font-medium text-slate-400">Direction</th>
                    <th className="text-left py-3 px-4 text-sm font-medium text-slate-400">Size</th>
                    <th className="text-left py-3 px-4 text-sm font-medium text-slate-400">Margin</th>
                    <th className="text-left py-3 px-4 text-sm font-medium text-slate-400">Leverage</th>
                    <th className="text-left py-3 px-4 text-sm font-medium text-slate-400">Entry</th>
                    <th className="text-left py-3 px-4 text-sm font-medium text-slate-400">Current</th>
                    <th className="text-left py-3 px-4 text-sm font-medium text-slate-400">PnL</th>
                    <th className="text-left py-3 px-4 text-sm font-medium text-slate-400">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map((pos) => {
                    const pnlNum = Number(BigInt(pos.pnl || '0')) / 1e18
                    const sizeNum = Number(BigInt(pos.sizeUsd)) / 1e18
                    const marginNum = Number(BigInt(pos.margin)) / 1e18
                    const entryNum = Number(BigInt(pos.entryPrice)) / 1e18
                    const curPrice = prices[pos.assetName as Asset] || 0
                    const lev = marginNum > 0 ? (sizeNum / marginNum).toFixed(1) : '—'

                    return (
                      <tr key={pos.id} className="border-b border-white/5 hover:bg-white/5 transition">
                        <td className="py-4 px-4 text-white font-medium">{pos.assetName}</td>
                        <td className="py-4 px-4">
                          <span className={`px-2 py-1 rounded-full text-xs font-medium ${
                            pos.isLong
                              ? 'bg-green-900/30 text-green-400'
                              : 'bg-red-900/30 text-red-400'
                          }`}>
                            {pos.isLong ? 'LONG' : 'SHORT'}
                          </span>
                        </td>
                        <td className="py-4 px-4 text-white">${sizeNum.toFixed(2)}</td>
                        <td className="py-4 px-4 text-yellow-400">${marginNum.toFixed(2)}</td>
                        <td className="py-4 px-4 text-slate-300">{lev}×</td>
                        <td className="py-4 px-4 text-slate-300">${entryNum.toFixed(2)}</td>
                        <td className="py-4 px-4 text-slate-300">${curPrice.toFixed(2)}</td>
                        <td className="py-4 px-4">
                          <span className={`font-medium ${pnlNum >= 0 ? 'text-green-400' : 'text-red-400'}`}>
                            {pnlNum >= 0 ? '+' : ''}{pnlNum.toFixed(2)}
                          </span>
                        </td>
                        <td className="py-4 px-4">
                          <div className="flex gap-2">
                            <button
                              onClick={() => { setReduceModalPos(pos); setReduceAmount(''); }}
                              className="px-3 py-1 bg-yellow-600 text-white text-xs rounded-md hover:bg-yellow-500 transition"
                            >
                              Reduce
                            </button>
                            <button
                              onClick={() => handleClose(pos)}
                              disabled={isLoading}
                              className="px-3 py-1 bg-red-600 text-white text-xs rounded-md hover:bg-red-500 transition"
                            >
                              Close
                            </button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Price Ticker Bar */}
        <div className="bg-white/5 border border-white/10 rounded-2xl p-4 backdrop-blur-md">
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-400">Oracle Prices (Alpha Vantage)</span>
            <div className="flex gap-6">
              {(['TSLA', 'AAPL', 'ETH', 'BTC'] as Asset[]).map((a) => (
                <div key={a} className="flex items-center gap-2">
                  <span className="text-xs text-slate-400">{a}</span>
                  <span className="text-sm font-mono text-white">
                    ${prices[a] > 0 ? prices[a].toLocaleString('en-US', { maximumFractionDigits: 2 }) : '—'}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Reduce Modal */}
      {reduceModalPos && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
          <div className="bg-[#1a1a1f] border border-white/10 rounded-2xl p-6 w-full max-w-md shadow-2xl">
            <h3 className="text-lg font-semibold text-yellow-400 mb-4">
              Reduce {reduceModalPos.assetName} {reduceModalPos.isLong ? 'LONG' : 'SHORT'}
            </h3>
            <p className="text-sm text-slate-400 mb-2">
              Current size: ${fmt(reduceModalPos.sizeUsd)}
            </p>
            <input
              type="number"
              min="0"
              step="1"
              value={reduceAmount}
              onChange={(e) => setReduceAmount(e.target.value)}
              className="w-full px-3 py-2 bg-slate-800 border border-white/10 rounded-lg text-white text-sm mb-4 focus:border-yellow-500/50 focus:outline-none"
              placeholder="Amount to reduce (USD)"
            />
            <div className="flex gap-3">
              <button
                onClick={handleReduce}
                disabled={isLoading || !reduceAmount}
                className="flex-1 py-2 bg-yellow-600 text-white rounded-lg font-medium text-sm hover:bg-yellow-500 transition disabled:opacity-50"
              >
                {isLoading ? 'Processing...' : 'Confirm Reduce'}
              </button>
              <button
                onClick={() => setReduceModalPos(null)}
                className="flex-1 py-2 bg-slate-700 text-white rounded-lg font-medium text-sm hover:bg-slate-600 transition"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
