'use client'

import { useRouter } from 'next/navigation'
import React, { useEffect, useState } from 'react'
import { useReadContract } from 'wagmi'
import { formatUnits } from 'viem'
import abi from '@/abis/LiquidityPool.json'
import { CONTRACTS } from '@/app/config/contracts'

const LIQ_POOL = CONTRACTS.LIQUIDITY_POOL

export default function LiquidityLanding() {
  const router = useRouter()
  const [liquidity, setLiquidity] = useState('0')
  const [reserved, setReserved] = useState('0')
  const [utilization, setUtilization] = useState('0')

  const { data: totalLiquidity } = useReadContract({
    address: LIQ_POOL,
    abi: abi.abi,
    functionName: 'totalLiquidity',
  })

  const { data: reservedLiquidity } = useReadContract({
    address: LIQ_POOL,
    abi: abi.abi,
    functionName: 'reservedLiquidity',
  })

  useEffect(() => {
    if (totalLiquidity && reservedLiquidity) {
      const tl = parseFloat(formatUnits(totalLiquidity, 6))
      const rl = parseFloat(formatUnits(reservedLiquidity, 6))
      const util = tl > 0 ? ((rl / tl) * 100).toFixed(2) : '0.00'
      setLiquidity(tl.toFixed(2))
      setReserved(rl.toFixed(2))
      setUtilization(util)
    }
  }, [totalLiquidity, reservedLiquidity])

  return (
    <div className="page-bg min-h-screen flex flex-col items-center justify-center px-4 py-12">
      <div className="relative z-10 w-full max-w-4xl mx-auto">
        <div className="flex flex-col items-center mb-10">
          <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-subtle)] mb-2">Liquidity Pool</span>
          <h1 className="text-3xl sm:text-4xl font-bold text-white mb-2 tracking-tight text-center">USDC Liquidity Pool</h1>
          <p className="text-[var(--text-muted)] text-sm sm:text-base text-center max-w-2xl">Deposit, withdraw, and claim fees from perpetual trading activity.</p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-8 mb-12">
          <GlassyCard
            label="📥 Deposit"
            desc="Add USDC to the pool and earn fees."
            onClick={() => router.push('/liquidity/deposit')}
          />
          <GlassyCard
            label="📤 Withdraw"
            desc="Redeem your LP tokens for USDC."
            onClick={() => router.push('/liquidity/withdraw')}
          />
          <GlassyCard
            label="💰 Claim Fees"
            desc="Collect your share of trading fees."
            onClick={() => router.push('/liquidity/claim')}
          />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-8">
          <StatCard title="💧 Total Liquidity" value={`$${liquidity}`} />
          <StatCard title="🔒 Reserved Liquidity" value={`$${reserved}`} />
          <StatCard title="📊 Utilization" value={`${utilization}%`} />
        </div>
      </div>
    </div>
  )
}

function GlassyCard({
  label,
  desc,
  onClick,
}: {
  label: string
  desc: string
  onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      className="w-full h-full rounded-2xl card-elevated px-6 py-8 flex flex-col items-start text-left cursor-pointer group hover:border-blue-500/30 focus:outline-none focus:ring-2 focus:ring-blue-500/40 transition-all duration-200"
    >
      <span className="font-semibold text-lg text-white mb-2 group-hover:text-blue-300 transition-colors">{label}</span>
      <span className="text-[var(--text-muted)] text-sm">{desc}</span>
    </button>
  )
}

function ActionButton({
  label,
  onClick,
}: {
  label: string
  onClick: () => void
}) {
  return (
    <button
      onClick={onClick}
      className="flex-1 px-6 py-3 rounded-xl bg-gradient-to-r from-purple-500 via-pink-500 to-blue-500 text-white text-lg font-bold shadow-md hover:scale-105 hover:shadow-xl transition-all duration-150 outline-none focus:ring-2 focus:ring-pink-400/40"
    >
      {label}
    </button>
  )
}

function StatCard({ title, value }: { title: string; value: string }) {
  return (
    <div className="card-elevated rounded-2xl p-6 text-center">
      <h3 className="text-sm text-[var(--text-muted)] mb-2">{title}</h3>
      <p className="text-2xl font-bold text-white">{value}</p>
    </div>
  )
}
