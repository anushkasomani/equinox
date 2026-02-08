'use client'
import React, { useState, useEffect, useCallback } from 'react'
import { useAccount } from 'wagmi'
import {
  Zap, Shield, TrendingUp, Activity, RefreshCw,
  ArrowUpRight, ArrowDownRight, Minus, DollarSign,
  Clock, CheckCircle, XCircle,
} from 'lucide-react'

const API = process.env.NEXT_PUBLIC_YELLOW_API || 'http://localhost:3001'

// ================================================================
// TYPES
// ================================================================

interface YellowStatus {
  connected: boolean
  address: string | null
  channelId: string | null
  balances?: { asset: string; amount: string }[]
}

interface NetDelta {
  globalNetDelta: Record<string, { longUsd: string; shortUsd: string; netUsd: string }>
  totalMarginLocked: string
  positionCount: number
}

interface FundingRate {
  asset: string
  assetId: number
  fundingRateBps: number
  markPrice: string
  spotPrice: string
  timestamp: number
}

interface SpotPrices {
  prices: Record<string, { mark: string; spot: string; spreadBps: number }>
}

interface SettlementStats {
  batchCount: number
  intervalMs: number
  isRunning: boolean
  maxFundingRateBps: number
  lastFundingRates: FundingRate[]
  lastBatch: { batchId?: string; success?: boolean; isFinal?: boolean; timestamp?: number } | null
}

interface Position {
  id: string
  asset: number
  assetName: string
  sizeUsd: string
  margin: string
  entryPrice: string
  currentPrice: string
  isLong: boolean
  pnl: string
  pnlPercent: number
  createdAt: number
}

// ================================================================
// HELPERS
// ================================================================

function formatUsd(raw: string, decimals = 18): string {
  if (!raw || raw === '0') return '$0.00'
  const num = Number(BigInt(raw)) / Math.pow(10, decimals)
  if (Math.abs(num) >= 1_000_000) return `$${(num / 1_000_000).toFixed(2)}M`
  if (Math.abs(num) >= 1_000) return `$${(num / 1_000).toFixed(2)}K`
  return `$${num.toFixed(2)}`
}

function formatPrice(raw: string): string {
  if (!raw || raw === '0') return '$0.00'
  const num = Number(BigInt(raw)) / 1e18
  return `$${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function timeAgo(ts: number): string {
  if (!ts) return 'never'
  const diff = Date.now() - ts
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`
  if (diff < 3_600_000) return `${Math.floor(diff / 60000)}m ago`
  return `${Math.floor(diff / 3600000)}h ago`
}

// ================================================================
// STATUS BADGE
// ================================================================

function StatusBadge({ connected }: { connected: boolean }) {
  return (
    <div className={`flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-bold ${
      connected
        ? 'bg-green-500/20 text-green-400 border border-green-500/30'
        : 'bg-red-500/20 text-red-400 border border-red-500/30'
    }`}>
      <div className={`w-2 h-2 rounded-full ${connected ? 'bg-green-400 animate-pulse' : 'bg-red-400'}`} />
      {connected ? 'Connected' : 'Disconnected'}
    </div>
  )
}

interface MarginBreakdown {
  users: Record<string, { marginLocked: string; positionCount: number }>
  totalMarginLocked: string
}

interface UserMarginInfo {
  user: string
  yellowConnected: boolean
  userMarginLocked: string
  otherUsersMarginLocked: string
  totalMarginLocked: string
  channelBalance: string
  availableForUser: string
  userPositionCount: number
}

// ================================================================
// MAIN PAGE
// ================================================================

export default function YellowPage() {
  const { address } = useAccount()

  // State
  const [yellowStatus, setYellowStatus] = useState<YellowStatus | null>(null)
  const [netDelta, setNetDelta] = useState<NetDelta | null>(null)
  const [fundingRates, setFundingRates] = useState<FundingRate[]>([])
  const [spotPrices, setSpotPrices] = useState<SpotPrices | null>(null)
  const [settlementStats, setSettlementStats] = useState<SettlementStats | null>(null)
  const [positions, setPositions] = useState<Position[]>([])
  const [userMargin, setUserMargin] = useState<UserMarginInfo | null>(null)
  const [marginBreakdown, setMarginBreakdown] = useState<MarginBreakdown | null>(null)
  const [loading, setLoading] = useState(true)
  const [settling, setSettling] = useState(false)
  const [lastRefresh, setLastRefresh] = useState(Date.now())

  // Fetch all data
  const fetchAll = useCallback(async () => {
    setLoading(true)
    try {
      const [statusRes, deltaRes, fundingRes, spotRes, settlRes, breakdownRes] = await Promise.allSettled([
        fetch(`${API}/yellow/status`).then(r => r.json()),
        fetch(`${API}/admin/net-delta`).then(r => r.json()),
        fetch(`${API}/admin/funding-rates`).then(r => r.json()),
        fetch(`${API}/admin/spot-prices`).then(r => r.json()),
        fetch(`${API}/admin/settlement-stats`).then(r => r.json()),
        fetch(`${API}/positions/margin-breakdown`).then(r => r.json()),
      ])

      if (statusRes.status === 'fulfilled') setYellowStatus(statusRes.value)
      if (deltaRes.status === 'fulfilled') setNetDelta(deltaRes.value)
      if (fundingRes.status === 'fulfilled') setFundingRates(fundingRes.value.snapshots || [])
      if (spotRes.status === 'fulfilled') setSpotPrices(spotRes.value)
      if (settlRes.status === 'fulfilled') setSettlementStats(settlRes.value)
      if (breakdownRes.status === 'fulfilled') setMarginBreakdown(breakdownRes.value)

      // Fetch user positions + per-user margin if wallet connected
      if (address) {
        try {
          const [posRes, marginRes] = await Promise.all([
            fetch(`${API}/positions/${address}`).then(r => r.json()),
            fetch(`${API}/positions/margin/${address}`).then(r => r.json()),
          ])
          setPositions(posRes.positions || [])
          setUserMargin(marginRes)
        } catch { /* ignore */ }
      }

      setLastRefresh(Date.now())
    } catch (e) {
      console.error('Failed to fetch Yellow data:', e)
    } finally {
      setLoading(false)
    }
  }, [address])

  useEffect(() => {
    fetchAll()
    const interval = setInterval(fetchAll, 15000) // refresh every 15s
    return () => clearInterval(interval)
  }, [fetchAll])

  // Manual settlement trigger
  const triggerSettlement = async () => {
    setSettling(true)
    try {
      const res = await fetch(`${API}/admin/settle`, { method: 'POST' })
      const data = await res.json()
      if (data.success) {
        await fetchAll()
      }
    } catch (e) {
      console.error('Settlement failed:', e)
    } finally {
      setSettling(false)
    }
  }

  return (
    <div className="min-h-screen relative bg-gradient-to-br from-black via-slate-950/80 to-gray-950 overflow-hidden">
      {/* Background effects */}
      <div className="absolute inset-0 z-0 pointer-events-none">
        <div className="absolute -top-32 -left-40 w-[600px] h-[500px] bg-gradient-to-tr from-yellow-500/20 via-amber-600/10 to-transparent rounded-full blur-3xl animate-pulse" />
        <div className="absolute top-2/3 right-1/4 w-[450px] h-[380px] bg-gradient-to-br from-yellow-500/15 via-orange-400/8 to-transparent rounded-full blur-3xl animate-pulse" style={{ animationDelay: '1s' }} />
        <div className="absolute top-1/4 left-2/3 w-[350px] h-[280px] bg-gradient-to-tl from-amber-400/15 via-yellow-300/5 to-transparent rounded-full blur-2xl animate-pulse" style={{ animationDelay: '2s' }} />
      </div>

      <div className="relative z-10 w-full max-w-7xl mx-auto px-6 py-8">
        {/* Header */}
        <div className="flex items-center justify-between mb-8">
          <div>
            <div className="flex items-center gap-3 mb-2">
              <div className="p-2 rounded-xl bg-gradient-to-br from-yellow-500 to-amber-600">
                <Zap className="w-6 h-6 text-white" />
              </div>
              <h1 className="text-4xl font-black text-transparent bg-clip-text bg-gradient-to-r from-yellow-200 via-amber-200 to-yellow-400 tracking-tight">
                Yellow Network
              </h1>
            </div>
            <p className="text-slate-400 text-sm ml-1">
              State channel powered off-chain trading • Trustless settlement via Adjudicator
            </p>
          </div>
          <div className="flex items-center gap-3">
            <StatusBadge connected={yellowStatus?.connected || false} />
            <button
              onClick={fetchAll}
              className="p-2 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 transition-all"
              title="Refresh"
            >
              <RefreshCw className={`w-4 h-4 text-slate-400 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {/* Connection Info Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-8">
          {/* Channel Status */}
          <div className="p-5 rounded-2xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60">
            <div className="flex items-center gap-2 mb-3">
              <Shield className="w-4 h-4 text-yellow-400" />
              <span className="text-sm font-semibold text-slate-300">Payment Channel</span>
            </div>
            <div className="text-xs text-slate-500 font-mono mb-1">
              {yellowStatus?.channelId
                ? `${yellowStatus.channelId.slice(0, 10)}...${yellowStatus.channelId.slice(-8)}`
                : 'No channel'
              }
            </div>
            <div className="text-xs text-slate-500">
              Engine: {yellowStatus?.address
                ? `${yellowStatus.address.slice(0, 6)}...${yellowStatus.address.slice(-4)}`
                : '—'
              }
            </div>
          </div>

          {/* Settlement Loop */}
          <div className="p-5 rounded-2xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60">
            <div className="flex items-center gap-2 mb-3">
              <Clock className="w-4 h-4 text-yellow-400" />
              <span className="text-sm font-semibold text-slate-300">Settlement Loop</span>
            </div>
            <div className="flex items-center gap-2 mb-1">
              {settlementStats?.isRunning ? (
                <CheckCircle className="w-3.5 h-3.5 text-green-400" />
              ) : (
                <XCircle className="w-3.5 h-3.5 text-red-400" />
              )}
              <span className="text-xs text-slate-400">
                {settlementStats?.isRunning ? 'Running' : 'Stopped'} • Every {((settlementStats?.intervalMs || 300000) / 1000)}s
              </span>
            </div>
            <div className="text-xs text-slate-500">
              Batches settled: {settlementStats?.batchCount || 0}
              {settlementStats?.lastBatch && ` • Last: ${timeAgo(settlementStats.lastBatch.timestamp || 0)}`}
            </div>
          </div>

          {/* Positions Summary */}
          <div className="p-5 rounded-2xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60">
            <div className="flex items-center gap-2 mb-3">
              <Activity className="w-4 h-4 text-yellow-400" />
              <span className="text-sm font-semibold text-slate-300">Engine Stats</span>
            </div>
            <div className="text-2xl font-bold text-white mb-1">
              {netDelta?.positionCount || 0} <span className="text-sm text-slate-400 font-normal">positions</span>
            </div>
            <div className="text-xs text-slate-500">
              Margin locked: {formatUsd(netDelta?.totalMarginLocked || '0')}
            </div>
          </div>
        </div>

        {/* Per-User Margin (multi-user) */}
        {address && userMargin && (
          <div className="mb-8">
            <h2 className="text-lg font-bold text-white mb-4 flex items-center gap-2">
              <Shield className="w-5 h-5 text-yellow-400" />
              Your Margin Allocation
              <span className="text-xs text-slate-500 font-normal ml-2">Multi-user margin isolation</span>
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
              <div className="p-4 rounded-xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60">
                <div className="text-xs text-slate-500 mb-1">Your Locked Margin</div>
                <div className="text-xl font-bold text-yellow-400">{formatUsd(userMargin.userMarginLocked)}</div>
                <div className="text-xs text-slate-600 mt-1">{userMargin.userPositionCount} position{userMargin.userPositionCount !== 1 ? 's' : ''}</div>
              </div>
              <div className="p-4 rounded-xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60">
                <div className="text-xs text-slate-500 mb-1">Available for You</div>
                <div className="text-xl font-bold text-green-400">{formatUsd(userMargin.availableForUser)}</div>
                <div className="text-xs text-slate-600 mt-1">Channel − others&apos; margin</div>
              </div>
              <div className="p-4 rounded-xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60">
                <div className="text-xs text-slate-500 mb-1">Others&apos; Margin</div>
                <div className="text-xl font-bold text-slate-300">{formatUsd(userMargin.otherUsersMarginLocked)}</div>
                <div className="text-xs text-slate-600 mt-1">Protected from your trades</div>
              </div>
              <div className="p-4 rounded-xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60">
                <div className="text-xs text-slate-500 mb-1">Channel Balance</div>
                <div className="text-xl font-bold text-white">{formatUsd(userMargin.channelBalance)}</div>
                <div className="text-xs text-slate-600 mt-1">Total pool (ytest.usd)</div>
              </div>
            </div>
          </div>
        )}

        {/* Margin Breakdown (all users) */}
        {marginBreakdown && Object.keys(marginBreakdown.users).length > 1 && (
          <div className="mb-8">
            <h2 className="text-lg font-bold text-white mb-4 flex items-center gap-2">
              <Activity className="w-5 h-5 text-yellow-400" />
              Margin Breakdown by User
              <span className="text-xs text-slate-500 font-normal ml-2">{Object.keys(marginBreakdown.users).length} traders</span>
            </h2>
            <div className="rounded-xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60 overflow-hidden">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-slate-800">
                    <th className="text-left py-3 px-4 text-xs font-medium text-slate-500">User</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">Margin Locked</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">Positions</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">Share</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(marginBreakdown.users).map(([addr, info]) => {
                    const total = BigInt(marginBreakdown.totalMarginLocked || '1')
                    const userShare = total > 0n ? Number(BigInt(info.marginLocked) * 10000n / total) / 100 : 0
                    const isYou = address && addr.toLowerCase() === address.toLowerCase()
                    return (
                      <tr key={addr} className="border-b border-slate-800/50">
                        <td className="py-3 px-4 text-sm font-mono text-slate-300">
                          {addr.slice(0, 6)}...{addr.slice(-4)}
                          {isYou && <span className="ml-2 text-xs text-yellow-400 font-bold">(You)</span>}
                        </td>
                        <td className="py-3 px-4 text-sm text-right text-yellow-400 font-bold">{formatUsd(info.marginLocked)}</td>
                        <td className="py-3 px-4 text-sm text-right text-slate-400">{info.positionCount}</td>
                        <td className="py-3 px-4 text-sm text-right text-slate-400">{userShare.toFixed(1)}%</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Global Net Delta */}
        <div className="mb-8">
          <h2 className="text-lg font-bold text-white mb-4 flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-yellow-400" />
            Global Net Delta
            <span className="text-xs text-slate-500 font-normal ml-2">Aggregate directional exposure per asset</span>
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            {netDelta && Object.entries(netDelta.globalNetDelta).map(([asset, data]) => {
              const net = BigInt(data.netUsd)
              const isLong = net > 0n
              const isBalanced = net === 0n
              return (
                <div key={asset} className="p-4 rounded-xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60">
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-white font-bold">{asset}</span>
                    <div className={`flex items-center gap-1 text-xs font-semibold px-2 py-0.5 rounded-full ${
                      isBalanced
                        ? 'bg-slate-700/50 text-slate-400'
                        : isLong
                        ? 'bg-green-500/20 text-green-400'
                        : 'bg-red-500/20 text-red-400'
                    }`}>
                      {isBalanced ? (
                        <><Minus className="w-3 h-3" /> Balanced</>
                      ) : isLong ? (
                        <><ArrowUpRight className="w-3 h-3" /> Net Long</>
                      ) : (
                        <><ArrowDownRight className="w-3 h-3" /> Net Short</>
                      )}
                    </div>
                  </div>
                  <div className="space-y-1 text-xs">
                    <div className="flex justify-between">
                      <span className="text-slate-500">Longs</span>
                      <span className="text-green-400">{formatUsd(data.longUsd)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">Shorts</span>
                      <span className="text-red-400">{formatUsd(data.shortUsd)}</span>
                    </div>
                    <div className="flex justify-between border-t border-slate-800 pt-1">
                      <span className="text-slate-400 font-medium">Net</span>
                      <span className={`font-bold ${isBalanced ? 'text-slate-400' : isLong ? 'text-green-400' : 'text-red-400'}`}>
                        {formatUsd(data.netUsd)}
                      </span>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        </div>

        {/* Funding Rates + Spot Prices */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 mb-8">
          {/* Funding Rates */}
          <div>
            <h2 className="text-lg font-bold text-white mb-4 flex items-center gap-2">
              <DollarSign className="w-5 h-5 text-yellow-400" />
              Funding Rates
              <span className="text-xs text-slate-500 font-normal ml-2">Per settlement interval</span>
            </h2>
            <div className="rounded-xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60 overflow-hidden">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-slate-800">
                    <th className="text-left py-3 px-4 text-xs font-medium text-slate-500">Asset</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">Rate (bps)</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">Direction</th>
                  </tr>
                </thead>
                <tbody>
                  {fundingRates.length > 0 ? fundingRates.map((fr) => (
                    <tr key={fr.asset} className="border-b border-slate-800/50">
                      <td className="py-3 px-4 text-sm text-white font-medium">{fr.asset}</td>
                      <td className={`py-3 px-4 text-sm text-right font-mono font-bold ${
                        fr.fundingRateBps === 0 ? 'text-slate-500' : fr.fundingRateBps > 0 ? 'text-green-400' : 'text-red-400'
                      }`}>
                        {fr.fundingRateBps > 0 ? '+' : ''}{fr.fundingRateBps}
                      </td>
                      <td className="py-3 px-4 text-xs text-right text-slate-400">
                        {fr.fundingRateBps > 0 ? 'Longs pay' : fr.fundingRateBps < 0 ? 'Shorts pay' : 'Neutral'}
                      </td>
                    </tr>
                  )) : (
                    <tr>
                      <td colSpan={3} className="py-6 text-center text-sm text-slate-500">
                        No funding data yet — triggers on first settlement
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mark vs Spot */}
          <div>
            <h2 className="text-lg font-bold text-white mb-4 flex items-center gap-2">
              <Activity className="w-5 h-5 text-yellow-400" />
              Mark vs Spot
              <span className="text-xs text-slate-500 font-normal ml-2">Price spread drives funding</span>
            </h2>
            <div className="rounded-xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60 overflow-hidden">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-slate-800">
                    <th className="text-left py-3 px-4 text-xs font-medium text-slate-500">Asset</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">Mark</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">Spot</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">Spread</th>
                  </tr>
                </thead>
                <tbody>
                  {spotPrices ? Object.entries(spotPrices.prices).map(([asset, data]) => (
                    <tr key={asset} className="border-b border-slate-800/50">
                      <td className="py-3 px-4 text-sm text-white font-medium">{asset}</td>
                      <td className="py-3 px-4 text-sm text-right text-slate-300 font-mono">{formatPrice(data.mark)}</td>
                      <td className="py-3 px-4 text-sm text-right text-slate-300 font-mono">{formatPrice(data.spot)}</td>
                      <td className={`py-3 px-4 text-sm text-right font-mono font-bold ${
                        data.spreadBps === 0 ? 'text-slate-500' : data.spreadBps > 0 ? 'text-amber-400' : 'text-cyan-400'
                      }`}>
                        {data.spreadBps > 0 ? '+' : ''}{data.spreadBps} bps
                      </td>
                    </tr>
                  )) : (
                    <tr>
                      <td colSpan={4} className="py-6 text-center text-sm text-slate-500">Loading...</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* User Positions (if connected) */}
        {address && positions.length > 0 && (
          <div className="mb-8">
            <h2 className="text-lg font-bold text-white mb-4 flex items-center gap-2">
              <Shield className="w-5 h-5 text-yellow-400" />
              Your Positions
            </h2>
            <div className="rounded-xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60 overflow-hidden">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-slate-800">
                    <th className="text-left py-3 px-4 text-xs font-medium text-slate-500">Asset</th>
                    <th className="text-left py-3 px-4 text-xs font-medium text-slate-500">Side</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">Size</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">Margin</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">Entry</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">Current</th>
                    <th className="text-right py-3 px-4 text-xs font-medium text-slate-500">PnL</th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map((pos) => {
                    const pnlNum = Number(pos.pnl) / 1e18
                    return (
                      <tr key={pos.id} className="border-b border-slate-800/50">
                        <td className="py-3 px-4 text-sm text-white font-medium">{pos.assetName}</td>
                        <td className="py-3 px-4">
                          <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${
                            pos.isLong ? 'bg-green-500/20 text-green-400' : 'bg-red-500/20 text-red-400'
                          }`}>
                            {pos.isLong ? 'LONG' : 'SHORT'}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-sm text-right text-slate-300">{formatUsd(pos.sizeUsd)}</td>
                        <td className="py-3 px-4 text-sm text-right text-yellow-400">{formatUsd(pos.margin)}</td>
                        <td className="py-3 px-4 text-sm text-right text-slate-300 font-mono">{formatPrice(pos.entryPrice)}</td>
                        <td className="py-3 px-4 text-sm text-right text-slate-300 font-mono">{formatPrice(pos.currentPrice)}</td>
                        <td className={`py-3 px-4 text-sm text-right font-bold ${pnlNum >= 0 ? 'text-green-400' : 'text-red-400'}`}>
                          {pnlNum >= 0 ? '+' : ''}{formatUsd(pos.pnl)}
                          <span className="text-xs ml-1 text-slate-500">({pos.pnlPercent.toFixed(1)}%)</span>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Settlement Action + How It Works */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 mb-8">
          {/* Manual Settlement */}
          <div className="p-6 rounded-2xl bg-slate-950/80 backdrop-blur-xl border border-yellow-500/20">
            <h3 className="text-lg font-bold text-white mb-2 flex items-center gap-2">
              <Zap className="w-5 h-5 text-yellow-400" />
              Settlement Batch
            </h3>
            <p className="text-sm text-slate-400 mb-4">
              Trigger a manual settlement: calculates funding rates, applies fees to margins, 
              signs the final state, and closes the app session for on-chain finality.
            </p>
            <button
              onClick={triggerSettlement}
              disabled={settling || !yellowStatus?.connected}
              className="px-6 py-3 rounded-xl font-bold bg-gradient-to-r from-yellow-500 to-amber-600 text-black shadow-lg hover:scale-105 transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:scale-100"
            >
              {settling ? '⏳ Settling...' : '⚡ Trigger Settlement'}
            </button>

            {settlementStats?.lastBatch && (
              <div className="mt-4 p-3 rounded-lg bg-white/5 text-xs space-y-1">
                <div className="flex justify-between">
                  <span className="text-slate-500">Last Batch</span>
                  <span className="text-slate-300">{settlementStats.lastBatch.batchId?.slice(0, 20)}...</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Status</span>
                  <span className={settlementStats.lastBatch.success ? 'text-green-400' : 'text-red-400'}>
                    {settlementStats.lastBatch.success ? '✅ Success' : '❌ Failed'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Final State</span>
                  <span className={settlementStats.lastBatch.isFinal ? 'text-yellow-400' : 'text-slate-500'}>
                    {settlementStats.lastBatch.isFinal ? '🔒 On-chain' : 'Pending'}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* How It Works */}
          <div className="p-6 rounded-2xl bg-slate-950/80 backdrop-blur-xl border border-slate-800/60">
            <h3 className="text-lg font-bold text-white mb-4">How Equinox × Yellow Works</h3>
            <div className="space-y-3">
              {[
                { step: '1', text: 'Deposit margin into Yellow payment channel', icon: '💰' },
                { step: '2', text: 'Trades execute instantly off-chain (0 gas)', icon: '⚡' },
                { step: '3', text: 'Every trade updates a co-signed app state', icon: '✍️' },
                { step: '4', text: 'Funding rates apply based on mark–spot spread', icon: '📊' },
                { step: '5', text: 'Settlement closes session → on-chain finality', icon: '🔒' },
                { step: '6', text: 'If anyone cheats → Adjudicator enforces last signed state', icon: '⚖️' },
              ].map(({ step, text, icon }) => (
                <div key={step} className="flex items-start gap-3">
                  <span className="text-lg">{icon}</span>
                  <div>
                    <span className="text-xs text-yellow-400 font-bold">Step {step}</span>
                    <p className="text-sm text-slate-300">{text}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="text-center py-8">
          <div className="text-xs text-slate-600 font-mono">
            Powered by <span className="text-yellow-400 font-bold">Yellow Network</span> • Nitrolite State Channels • Sepolia Testnet
          </div>
          <div className="text-xs text-slate-700 mt-1">
            Last refreshed: {timeAgo(lastRefresh)}
          </div>
        </div>
      </div>
    </div>
  )
}
