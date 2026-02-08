import { useEffect, useState } from 'react'
import { useAccount, useReadContracts } from 'wagmi'
import { CONTRACTS } from '@/app/config/contracts'
import PerpEngineABI from '@/abis/PerpEngine.json'

const ASSETS = [
  { id: 0, label: 'TSLA' },
  { id: 1, label: 'AAPL' },
] as const

interface Position {
  id: string
  asset: string
  assetEnum: number
  direction: string
  collateral: number
  leverage: number
  size: number
  entryPrice: number
  currentPrice: number
  pnl: number
  pnlPercentage: string
  fundingRate: number
}

export function useUserPositions() {
  const { address } = useAccount()
  const [positions, setPositions] = useState<Position[]>([])
  const [loading, setLoading] = useState(true)

  // Read positions for all assets from PerpEngine
  const positionReads = useReadContracts({
    contracts: ASSETS.map((a) => ({
      address: CONTRACTS.PERP_ENGINE,
      abi: PerpEngineABI.abi as any,
      functionName: 'getPosition' as const,
      args: [address!, a.id],
    })),
    query: {
      enabled: !!address,
      refetchInterval: 5_000,
    },
  })

  // Read PnL for all assets
  const pnlReads = useReadContracts({
    contracts: ASSETS.map((a) => ({
      address: CONTRACTS.PERP_ENGINE,
      abi: PerpEngineABI.abi as any,
      functionName: 'getPnL' as const,
      args: [a.id, address!],
    })),
    query: {
      enabled: !!address,
      refetchInterval: 5_000,
    },
  })

  // Read oracle prices (TSLA + AAPL)
  const priceReads = useReadContracts({
    contracts: [
      {
        address: CONTRACTS.TSLA_ORACLE,
        abi: [
          {
            inputs: [],
            name: 'getPriceTSLA',
            outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
            stateMutability: 'view',
            type: 'function',
          },
        ] as const,
        functionName: 'getPriceTSLA',
      },
      {
        address: CONTRACTS.AAPL_ORACLE,
        abi: [
          {
            inputs: [],
            name: 'getPriceAAPL',
            outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
            stateMutability: 'view',
            type: 'function',
          },
        ] as const,
        functionName: 'getPriceAAPL',
      },
    ],
    query: {
      refetchInterval: 5_000,
    },
  })

  useEffect(() => {
    if (!address) {
      setPositions([])
      setLoading(false)
      return
    }

    if (positionReads.isLoading || pnlReads.isLoading || priceReads.isLoading) {
      setLoading(true)
      return
    }

    const mapped: Position[] = []

    for (let i = 0; i < ASSETS.length; i++) {
      const posResult = positionReads.data?.[i]
      if (!posResult || posResult.status !== 'success' || !posResult.result) continue

      const [sizeUsd, collateral, entryPrice, entryFundingRate, isLong, lastBorrowingUpdate] =
        posResult.result as [bigint, bigint, bigint, bigint, boolean, bigint]

      // Skip positions with zero size
      if (sizeUsd === 0n) continue

      const sizeNum = Number(sizeUsd) / 1e6
      const collateralNum = Number(collateral) / 1e6
      const entryPriceNum = Number(entryPrice) / 1e18

      // PnL from contract
      const pnlResult = pnlReads.data?.[i]
      const pnlRaw = pnlResult?.status === 'success' ? (pnlResult.result as bigint) : 0n
      const pnlNum = Number(pnlRaw) / 1e6

      // Current price from oracle
      const priceResult = priceReads.data?.[i]
      const currentPriceRaw = priceResult?.status === 'success' ? (priceResult.result as bigint) : 0n
      const currentPriceNum = Number(currentPriceRaw) / 100 // oracle returns price * 100

      const pnlPct = collateralNum > 0 ? ((pnlNum / collateralNum) * 100).toFixed(2) + '%' : '0%'

      mapped.push({
        id: `${ASSETS[i].label}-${address}`,
        asset: ASSETS[i].label,
        assetEnum: ASSETS[i].id,
        direction: isLong ? 'Long' : 'Short',
        collateral: collateralNum,
        leverage: collateralNum > 0 ? parseFloat((sizeNum / collateralNum).toFixed(2)) : 1,
        size: sizeNum,
        entryPrice: entryPriceNum,
        currentPrice: currentPriceNum,
        pnl: pnlNum,
        pnlPercentage: pnlPct,
        fundingRate: Number(entryFundingRate) / 1e18,
      })
    }

    setPositions(mapped)
    setLoading(false)
  }, [address, positionReads.data, positionReads.isLoading, pnlReads.data, pnlReads.isLoading, priceReads.data, priceReads.isLoading])

  return { positions, loading }
}
