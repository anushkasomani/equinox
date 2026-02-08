'use client'

import { useWriteContract, useAccount } from 'wagmi'
import { useState } from 'react'
import abi from '@/abis/LiquidityPool.json'
import { CONTRACTS } from '@/app/config/contracts'

const LIQ_POOL = CONTRACTS.LIQUIDITY_POOL
const ABI = abi.abi

export default function ClaimPage() {
  const { writeContractAsync } = useWriteContract()
  const { isConnected } = useAccount()

  const [loading, setLoading] = useState(false)

  const handleClaim = async () => {
    if (!isConnected) {
      alert('⚠️ Please connect your wallet.')
      return
    }
    try {
      setLoading(true)
      await writeContractAsync({
        address: LIQ_POOL,
        abi: ABI,
        functionName: 'claimFees',
        args: [],
      })
      alert('✅ Fees claimed successfully!')
    } catch (err) {
      console.error(err)
      alert('❌ Claim failed. Please check your wallet or contract.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="page-bg min-h-screen flex items-center justify-center px-4 py-12">
      <div className="relative z-10 w-full max-w-md card-elevated p-8 flex flex-col gap-6">
        <div className="text-center mb-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-subtle)]">Liquidity</span>
          <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight mt-1">Claim Rewards</h1>
          <p className="text-[var(--text-muted)] text-sm mt-2">
            Collect your share of trading fees from protocol activity.
          </p>
        </div>
        {!isConnected && (
          <div className="text-center py-4 text-amber-400 font-semibold text-sm">
            Connect your wallet to claim
          </div>
        )}
        <div className="card rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between">
            <span className="text-[var(--text-muted)] text-sm">Claimable Rewards</span>
            <span className="font-semibold text-white">Auto-calculated</span>
          </div>
          <button
            onClick={handleClaim}
            disabled={loading || !isConnected}
            className="w-full py-3 rounded-xl font-bold text-lg bg-gradient-to-r from-blue-500 to-cyan-600 text-white shadow-lg hover:from-blue-400 hover:to-cyan-500 transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-blue-500/40 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {!isConnected ? 'Connect Wallet' : loading ? 'Processing...' : 'Claim Fees'}
          </button>
        </div>
      </div>
    </div>
  )
}
