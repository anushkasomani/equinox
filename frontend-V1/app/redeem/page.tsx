'use client';

import React, { useState, useEffect } from 'react';
import { 
  useAccount, 
  useWriteContract, 
  useWaitForTransactionReceipt, 
  useSimulateContract,
  BaseError,
  useConnectorClient
} from 'wagmi';
import VaultABI from '../../utils/vault.json';
import { CONTRACTS } from '@/app/config/contracts';

const VAULT_ADDRESS = CONTRACTS.VAULT;

const assetLabelToEnum = {
  sTSLA: 0, 
  sAAPL: 1,
} as const;
type AssetLabel = keyof typeof assetLabelToEnum;

export default function RedeemStockPage() {
  const [stockToRedeem, setStockToRedeem] = useState('');
  const [assetType, setAssetType] = useState<AssetLabel>('sTSLA');
  const [simulationError, setSimulationError] = useState<string | null>(null);
  const [txError, setTxError] = useState<string | null>(null);

  const { address, isConnected } = useAccount();
  const { data: connectorClient } = useConnectorClient();

  // Simulate redeemStock
  const { 
    data: simulationData, 
    error: simulationErrorRaw, 
    isError: isSimulationError,
    refetch: simulateTransaction,
    isFetching: isSimulating
  } = useSimulateContract({
    address: VAULT_ADDRESS,
    abi: VaultABI.abi,
    functionName: 'redeemStock',
    args: [
      assetLabelToEnum[assetType],
      BigInt(Math.floor(Number(stockToRedeem) * 1e18)),
    ],
    query: { enabled: false }
  });

  // Write contract hook
  const { 
    writeContract, 
    error: writeError, 
    isPending: isWritePending, 
    data: hash 
  } = useWriteContract();

  // Transaction receipt hook
  const { 
    isLoading: isTxLoading, 
    isSuccess: isTxSuccess,
    error: txErrorRaw
  } = useWaitForTransactionReceipt({ hash });

  // Handle simulation errors
  useEffect(() => {
    if (simulationErrorRaw) {
      let errorMsg = 'Simulation failed';
      let rawMsg = '';

      if (simulationErrorRaw instanceof BaseError) {
        const revertError = simulationErrorRaw.walk(err =>
          err instanceof BaseError && err.name === 'ContractFunctionExecutionError'
        );
        if (revertError) {
          errorMsg = revertError.shortMessage || revertError.message;
          rawMsg = revertError.message || '';
        } else {
          errorMsg = simulationErrorRaw.shortMessage || simulationErrorRaw.message;
          rawMsg = simulationErrorRaw.message || '';
        }
        if (simulationErrorRaw.cause?.message) {
          rawMsg = simulationErrorRaw.cause.message;
        }
      } else {
        errorMsg = simulationErrorRaw.message || String(simulationErrorRaw);
        rawMsg = simulationErrorRaw.message || String(simulationErrorRaw);
      }

      const revertReasonMatch = rawMsg.match(/revert\s([^\n"]+)/);
      if (revertReasonMatch && revertReasonMatch[1]) {
        errorMsg = revertReasonMatch[1];
      }

      if (errorMsg.includes('NotStarted')) errorMsg = 'Protocol not initialized. Contact support.';
      if (errorMsg.includes('FeeReceiverNotSet')) errorMsg = 'Fee receiver not configured. Contact support.';
      if (errorMsg.toLowerCase().includes('insufficient')) errorMsg = 'Insufficient balance or allowance.';
      if (errorMsg.toLowerCase().includes('circuit breaker')) errorMsg = 'Market circuit breaker triggered. Try again later.';

      setSimulationError(errorMsg);
      console.error("Simulation Error Details:", simulationErrorRaw);
    } else {
      setSimulationError(null);
    }
  }, [simulationErrorRaw]);

  // Handle transaction errors
  useEffect(() => {
    if (writeError || txErrorRaw) {
      const error = writeError || txErrorRaw;
      let errorMsg = 'Transaction failed';
      if (error instanceof BaseError) {
        const revertError = error.walk(err => 
          err instanceof BaseError && err.name === 'ContractFunctionExecutionError'
        );
        errorMsg = revertError?.shortMessage || error.shortMessage || error.message;
      }
      setTxError(errorMsg);
    } else {
      setTxError(null);
    }
  }, [writeError, txErrorRaw]);

  // Trigger simulation on input change
  useEffect(() => {
    if (isConnected && connectorClient && stockToRedeem && Number(stockToRedeem) > 0) {
      simulateTransaction();
    } else {
      setSimulationError(null);
    }
  }, [stockToRedeem, assetType, isConnected, connectorClient]);

  const handleRedeemStock = async () => {
    if (!isConnected) {
      alert('Connect your wallet first');
      return;
    }
    if (!stockToRedeem || isNaN(Number(stockToRedeem)) || Number(stockToRedeem) <= 0) {
      alert('Enter a valid amount to redeem');
      return;
    }
    if (simulationData?.request) {
      writeContract(simulationData.request);
    } else {
      alert('Please wait for simulation to complete');
    }
  };

  // Status message
  let statusMsg = '';
  if (isSimulating) statusMsg = 'Simulating transaction...';
  if (isWritePending) statusMsg = 'Confirming in wallet...';
  if (isTxLoading) statusMsg = 'Processing transaction...';
  if (isTxSuccess) statusMsg = 'Stock redeemed successfully!';

  return (
    <div className="page-bg min-h-screen flex items-center justify-center px-4 py-12">
      <div className="relative z-10 w-full max-w-md card-elevated p-8 flex flex-col gap-6">
        <div className="text-center mb-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-subtle)]">Redeem</span>
          <h1 className="text-2xl sm:text-3xl font-bold text-white tracking-tight mt-1">Redeem Synth</h1>
          <p className="text-[var(--text-muted)] text-sm mt-2">
            Redeem your synthetic assets for USDC.
          </p>
        </div>
        {!isConnected && (
          <div className="text-center py-4 text-amber-400 font-semibold text-sm">
            Connect your wallet to begin
          </div>
        )}
        <div className="flex flex-col gap-3">
          <label className="text-[var(--text-muted)] font-medium text-sm">Asset</label>
          <select
            className="w-full bg-[var(--surface)] border border-[var(--border)] rounded-xl px-4 py-3 text-white focus:outline-none focus:ring-2 focus:ring-emerald-500/40 focus:border-emerald-500/40 disabled:opacity-50"
            value={assetType}
            onChange={e => setAssetType(e.target.value as AssetLabel)}
            disabled={!isConnected}
          >
            <option value="sTSLA">sTSLA</option>
            <option value="sAAPL">sAAPL</option>
          </select>
        </div>
        <div className="flex flex-col gap-3">
          <label className="text-[var(--text-muted)] font-medium text-sm">Stock to Redeem</label>
          <input
            type="number"
            min="0.01"
            step="any"
            className="w-full bg-[var(--surface)] border border-[var(--border)] rounded-xl px-4 py-3 text-white focus:outline-none focus:ring-2 focus:ring-emerald-500/40 focus:border-emerald-500/40 placeholder-[var(--text-subtle)] disabled:opacity-50"
            placeholder="Enter amount"
            value={stockToRedeem}
            onChange={e => setStockToRedeem(e.target.value)}
            disabled={!isConnected}
          />
        </div>
        <button
          className="w-full py-3 rounded-xl font-bold text-lg bg-gradient-to-r from-emerald-500 to-teal-600 text-white shadow-lg hover:from-emerald-400 hover:to-teal-500 transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-emerald-500/40 disabled:opacity-50 disabled:cursor-not-allowed"
          onClick={handleRedeemStock}
          disabled={
            !isConnected ||
            isSimulating ||
            isWritePending ||
            isTxLoading ||
            !stockToRedeem ||
            !!simulationError
          }
        >
          {!isConnected ? 'Connect Wallet' : isWritePending || isTxLoading ? 'Processing...' : 'Redeem Stock'}
        </button>
        <div className="min-h-[70px] flex flex-col gap-2">
          {simulationError && (
            <div className="text-red-400 p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-sm font-medium">
              <strong>Simulation Error:</strong> {simulationError}
            </div>
          )}
          {txError && (
            <div className="text-red-400 p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-sm font-medium">
              <strong>Transaction Error:</strong> {txError}
            </div>
          )}
          {statusMsg && (
            <div className={`text-center p-3 rounded-xl text-sm font-medium ${
              isTxSuccess ? 'bg-emerald-500/10 border border-emerald-500/20 text-emerald-400' : 'bg-blue-500/10 border border-blue-500/20 text-blue-400'
            }`}>
              {statusMsg}
            </div>
          )}
          {isTxSuccess && hash && (
            <a
              href={`https://sepolia.etherscan.io/tx/${hash}`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-emerald-400 hover:underline text-center text-sm font-medium"
            >
              View on Etherscan
            </a>
          )}
        </div>
      </div>
    </div>
  );
}
