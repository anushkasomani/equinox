'use client';

import React, { useState, useEffect } from 'react';
import { ethers } from 'ethers';
import {
  useAccount,
  useWriteContract,
  useWalletClient,
  useWaitForTransactionReceipt,
  BaseError,
  useConnectorClient,
} from 'wagmi';
import VaultABI from '../../utils/vault.json';
import toast, { Toaster } from 'react-hot-toast';
import { CONTRACTS } from '@/app/config/contracts';

const VAULT_ADDRESS = CONTRACTS.VAULT;
const ASSET_TYPES = {
  sTSLA: 0,
  sAAPL: 1,
} as const;
type AssetLabel = keyof typeof ASSET_TYPES;

export default function MintPage() {
  const [shares, setShares] = useState('');
  const [assetType, setAssetType] = useState<AssetLabel>('sTSLA');
  const [transactionError, setTransactionError] = useState('');
  const [simulationError, setSimulationError] = useState<string>('');
  const [lastTxHash, setLastTxHash] = useState<string | null>(null);

  // Wallet hooks
  const { address, isConnected } = useAccount();
  const { data: connectorClient } = useConnectorClient();
  const { data: walletClient } = useWalletClient();

  // Transaction hooks
  const {
    writeContract,
    error: writeError,
    isPending: isWritePending,
    data: hash
  } = useWriteContract();
  const txReceipt = useWaitForTransactionReceipt({ hash });

  // Error handling effects
  useEffect(() => {
    const error = writeError || txReceipt.error;
    if (error) {
      setTransactionError(extractErrorMessage(error));
    } else if (txReceipt.isSuccess) {
      setTransactionError('');
    }
  }, [writeError, txReceipt.error, txReceipt.isSuccess]);

  // Transaction execution — everything is on Sepolia, call Vault directly
  const handleOpenPosition = async () => {
    if (!validateInputs()) return;
    setTransactionError('');
    setLastTxHash(null);
    try {
      toast.loading('Processing transaction...', { id: 'tx' });
      await executeDirectTransaction();
    } catch (error: any) {
      toast.error(error.message || 'Transaction failed', { id: 'tx' });
      setTransactionError(error.message || 'Transaction failed');
    }
  };

  // Helper functions
  function validateInputs() {
    if (!isConnected || !connectorClient) {
      alert('Connect your wallet first');
      return false;
    }
    if (!shares || isNaN(Number(shares)) || Number(shares) <= 0) {
      alert('Enter a valid number of shares');
      return false;
    }
    return true;
  }

  /** Known custom error selectors from Vault / LiquidityPool */
  const INSUFFICIENT_LIQUIDITY_SELECTOR = '0xbb55fd27';
  const TRANSFER_FAILED_SELECTOR = '0xce2c43c7';

  function extractErrorMessage(error: unknown): string {
    if (!error) return '';
    const raw = error instanceof BaseError ? (error as BaseError).message : String(error);
    const data = (error as { data?: string })?.data;
    const revertData = typeof data === 'string' ? data : '';
    if (revertData.includes(INSUFFICIENT_LIQUIDITY_SELECTOR) || raw.includes('bb55fd27')) {
      return 'InsufficientLiquidity: The Liquidity Pool does not have enough USDC to back this mint. Deposit USDC at Liquidity → Deposit first, then try again.';
    }
    if (revertData.includes(TRANSFER_FAILED_SELECTOR) || raw.includes('ce2c43c7')) {
      return 'TransferofFundsFailed: Check your USDC balance and that you’ve approved the Vault to spend USDC.';
    }
    if (error instanceof BaseError) {
      const revertError = error.walk(err =>
        err instanceof BaseError && err.name === 'ContractFunctionExecutionError'
      ) as BaseError | undefined;
      return revertError?.shortMessage ?? (error as BaseError).shortMessage ?? error.message;
    }
    return error instanceof Error ? error.message : raw;
  };

  const executeDirectTransaction = async () => {
    if (!walletClient) throw new Error('Wallet client unavailable');
    if (!address) throw new Error('No connected address');
    const provider = new ethers.BrowserProvider(walletClient.transport);
    const signer = await provider.getSigner();

    const vault = new ethers.Contract(VAULT_ADDRESS, VaultABI.abi, signer);
    const usdcAddress = CONTRACTS.USDC;
    const usdc = new ethers.Contract(usdcAddress, [
      "function approve(address,uint256) returns (bool)",
      "function allowance(address,address) view returns (uint256)",
    ], signer);

    // shares input = number of shares in 18 decimals
    const sharesAmount = BigInt(Math.floor(Number(shares) * 1e18));

    // USDC has 6 decimals. Approve enough for this mint: ~120% of (shares * rough price) in 6 decimals.
    // Use 1M USDC (1e12 raw) so any reasonable mint is covered; Vault only pulls what it needs.
    const USDC_DECIMALS = 6;
    const approveAmount = BigInt(1_000_000 * 10 ** USDC_DECIMALS); // 1_000_000 USDC
    toast.loading('Approving USDC...', { id: 'tx' });
    const approveTx = await usdc.approve(VAULT_ADDRESS, approveAmount);
    await approveTx.wait();
    toast('USDC approved!', { icon: '✅', id: 'tx' });

    toast.loading('Opening position...', { id: 'tx' });
    const mainTx = await vault.openPosition(
      ASSET_TYPES[assetType],
      sharesAmount
    );
    const receipt = await mainTx.wait();
    setLastTxHash(receipt?.hash ?? mainTx.hash ?? null);
    toast.success('Position opened successfully!', { id: 'tx' });
  };



  useEffect(() => {
    if (simulationError) {
      toast.error('Simulation error: ' + simulationError);
    }
  }, [simulationError]);

  const getStatusMessage = () => {
    if (isWritePending) return 'Confirming in wallet...';
    if (txReceipt.isLoading) return 'Processing transaction...';
    if (txReceipt.isSuccess || lastTxHash) return 'Position opened successfully!';
    return '';
  };
  const explorerLink = (txReceipt.isSuccess && hash) || lastTxHash
    ? `https://sepolia.etherscan.io/tx/${hash ?? lastTxHash}`
    : null;

  const statusMessage = getStatusMessage();
  const isProcessing = isWritePending || txReceipt.isLoading;
  const isDisabled = !isConnected || isProcessing || !shares;

  return (
    <>
      <Toaster position="top-right" />
      <div className="page-bg min-h-screen flex items-center justify-center px-4 py-12">
        <div className="relative z-10 w-full max-w-md card-elevated p-8 flex flex-col gap-6">
          <div className="text-center mb-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-subtle)]">Mint</span>
            <h2 className="text-2xl sm:text-3xl font-bold text-white tracking-tight mt-1">Open Position</h2>
          </div>
          {!isConnected && (
            <div className="text-center py-4 text-amber-400 font-semibold text-sm">
              Connect your wallet to begin
            </div>
          )}
          <div className="flex flex-col gap-3">
            <label className="text-[var(--text-muted)] font-medium text-sm">Asset</label>
            <select
              className="w-full bg-[var(--surface)] border border-[var(--border)] rounded-xl px-4 py-3 text-white focus:outline-none focus:ring-2 focus:ring-amber-500/40 focus:border-amber-500/40 disabled:opacity-50"
              value={assetType}
              onChange={e => setAssetType(e.target.value as AssetLabel)}
              disabled={!isConnected}
            >
              <option value="sTSLA">sTSLA</option>
              <option value="sAAPL">sAAPL</option>
            </select>
          </div>
          <div className="flex flex-col gap-3">
            <label className="text-[var(--text-muted)] font-medium text-sm">Number of Shares</label>
            <input
              type="number"
              min="0.01"
              step="any"
              className="w-full bg-[var(--surface)] border border-[var(--border)] rounded-xl px-4 py-3 text-white focus:outline-none focus:ring-2 focus:ring-amber-500/40 focus:border-amber-500/40 disabled:opacity-50"
              placeholder="Enter value"
              value={shares}
              onChange={e => setShares(e.target.value)}
              disabled={!isConnected}
            />
          </div>
          <button
            className="w-full py-3 rounded-xl font-bold text-lg bg-gradient-to-r from-amber-500 to-yellow-600 text-white shadow-lg hover:from-amber-400 hover:to-yellow-500 transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-amber-500/40 disabled:opacity-50 disabled:cursor-not-allowed"
            onClick={handleOpenPosition}
            disabled={isDisabled}
          >
            {!isConnected ? 'Connect Wallet' : 
             isProcessing ? 'Processing...' : 'Open Position'}
          </button>
          <div className="min-h-[100px] flex flex-col gap-2">
            {simulationError && (
              <div className="text-red-400 p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-sm font-medium">
                <strong>Simulation Error:</strong> {simulationError}
                <div className="text-sm mt-1">
                  {simulationError.includes('NotStarted') && 'Protocol not initialized - contact support'}
                  {simulationError.includes('FeeReceiverNotSet') && 'Fee receiver not configured - contact support'}
                  {simulationError.includes('InsufficientFundForPayout') && 'Insufficient USDC balance or allowance'}
                  {simulationError.includes('CircuitBreaker') && 'Price feed issue - try again later'}
                </div>
              </div>
            )}
            {transactionError && (
              <div className="text-red-400 p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-sm font-medium">
                <strong>Transaction Error:</strong> {transactionError}
              </div>
            )}
            {statusMessage && (
              <div className={`text-center p-3 rounded-xl font-medium text-sm ${
                (txReceipt.isSuccess || lastTxHash) ? 'bg-emerald-500/10 border border-emerald-500/20 text-emerald-400' : 'bg-blue-500/10 border border-blue-500/20 text-blue-400'
              }`}>
                {statusMessage}
              </div>
            )}
            {explorerLink && (
              <a 
                href={explorerLink}
                target="_blank"
                rel="noopener noreferrer"
                className="text-amber-400 hover:underline text-center font-medium text-sm"
              >
                View on Etherscan
              </a>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
