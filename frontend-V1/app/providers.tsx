'use client';

import Link from 'next/link';
import '@rainbow-me/rainbowkit/styles.css';
import {
  RainbowKitProvider,
  ConnectButton,
  getDefaultConfig,
} from '@rainbow-me/rainbowkit';
import { WagmiProvider } from 'wagmi';
import { arbitrum, arbitrumSepolia, sepolia, avalancheFuji } from 'wagmi/chains';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { ReactNode } from 'react';
import { Toaster } from 'react-hot-toast';

export default function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(() => new QueryClient());

  const config = getDefaultConfig({
    appName: 'Equinox',
    projectId: 'e872ba5075a2eb7e208dcaeb0bd70e37',
    chains: [avalancheFuji, sepolia, arbitrum, arbitrumSepolia],
    ssr: false,
  });

  const navLink =
    'px-3 py-2 rounded-lg text-[var(--text-muted)] hover:text-white hover:bg-white/5 transition-colors font-medium text-sm';

  return (
    <WagmiProvider config={config}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider>
          <Toaster
            position="top-right"
            toastOptions={{
              style: {
                background: 'var(--surface-elevated)',
                color: 'var(--text)',
                border: '1px solid var(--border)',
              },
              success: { iconTheme: { primary: '#10b981', secondary: 'var(--surface)' } },
              error: { iconTheme: { primary: '#f43f5e', secondary: 'var(--surface)' } },
            }}
          />
          <header className="sticky top-0 z-50 w-full bg-[var(--surface)]/95 backdrop-blur-md border-b border-[var(--border)]">
            <div className="max-w-7xl mx-auto flex justify-between items-center px-4 sm:px-6 py-3">
              <div className="flex items-center gap-8">
                <Link
                  href="/landing-page"
                  className="text-xl font-bold tracking-tight text-white hover:opacity-90 transition-opacity"
                >
                  Equinox
                </Link>
                <nav className="flex flex-wrap items-center gap-1">
                  <Link href="/mint" className={navLink}>
                    Mint
                  </Link>
                  <Link
                    href="/trade-yellow"
                    className={`${navLink} flex items-center gap-1.5 text-amber-400 hover:text-amber-300`}
                  >
                    <span className="w-1.5 h-1.5 bg-amber-400 rounded-full animate-pulse" />
                    Trade Yellow
                  </Link>
                  <Link href="/liquidity" className={navLink}>
                    Liquidity
                  </Link>
                  <Link href="/redeem" className={navLink}>
                    Redeem
                  </Link>
                  <Link href="/yellow" className={navLink}>
                    Dashboard
                  </Link>
                </nav>
              </div>
              <ConnectButton />
            </div>
          </header>
          <main className="min-h-screen bg-[var(--background)]">
            {children}
          </main>
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
