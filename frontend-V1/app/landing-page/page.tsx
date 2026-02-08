'use client'

import React from 'react'
import Link from 'next/link'
import {
  Coins,
  ArrowLeftRight,
  Zap,
  Droplets,
  LayoutDashboard,
  ArrowRight,
  Shield,
  Sparkles,
} from 'lucide-react'

const FEATURES = [
  {
    title: 'Mint',
    tagline: 'Synthetic stocks with USDC',
    description: 'Mint sTSLA and sAAPL by depositing USDC into the on-chain Vault. No KYC, no custodians—just connect and mint.',
    href: '/mint',
    icon: Coins,
    accent: 'from-amber-500 to-yellow-600',
    borderHover: 'hover:border-amber-500/40',
  },
  {
    title: 'Redeem',
    tagline: 'Burn synths for USDC',
    description: 'Redeem sTSLA or sAAPL for USDC anytime. Oracle-backed pricing and instant settlement on Sepolia.',
    href: '/redeem',
    icon: ArrowLeftRight,
    accent: 'from-emerald-500 to-teal-600',
    borderHover: 'hover:border-emerald-500/40',
  },
  {
    title: 'Trade ⚡ Yellow',
    tagline: 'Gasless perpetuals',
    description: 'Trade perpetuals via Yellow Network. Deposit USDC once, then open and close positions with no per-trade gas.',
    href: '/trade-yellow',
    icon: Zap,
    accent: 'from-yellow-400 to-amber-500',
    borderHover: 'hover:border-yellow-400/50',
  },
  {
    title: 'Liquidity Pool',
    tagline: 'Earn from the protocol',
    description: 'Provide USDC to the pool and earn fees from perpetual traders and minters. Deposit, withdraw, and claim.',
    href: '/liquidity',
    icon: Droplets,
    accent: 'from-blue-500 to-cyan-500',
    borderHover: 'hover:border-blue-500/40',
  },
  {
    title: 'Dashboard',
    tagline: 'Positions & Yellow status',
    description: 'View your Yellow channel balance, open positions, funding rates, and protocol status in one place.',
    href: '/yellow',
    icon: LayoutDashboard,
    accent: 'from-violet-500 to-purple-600',
    borderHover: 'hover:border-violet-500/40',
  },
] as const

function FeatureCard({
  title,
  tagline,
  description,
  href,
  icon: Icon,
  accent,
  borderHover,
  index,
}: (typeof FEATURES)[number] & { index: number }) {
  return (
    <Link
      href={href}
      className={`
        group relative block p-6 sm:p-8 rounded-2xl
        bg-[var(--surface)] border border-[var(--border)]
        transition-all duration-300
        hover:border-[var(--border-strong)] hover:bg-[var(--surface-elevated)]
        hover:shadow-[0_8px_32px_rgba(0,0,0,0.3)]
        ${borderHover}
        opacity-0 animate-fade-in-up
      `}
      style={{ animationDelay: `${index * 80}ms` }}
    >
      <div className="flex flex-col h-full min-h-[200px]">
        <div className="flex items-start justify-between gap-4 mb-4">
          <div
            className={`p-3 rounded-xl bg-gradient-to-br ${accent} shadow-lg group-hover:scale-105 transition-transform duration-300`}
          >
            <Icon className="w-6 h-6 text-white" strokeWidth={2} />
          </div>
          <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
            {tagline}
          </span>
        </div>
        <h3 className="text-xl font-bold text-white mb-2 group-hover:text-[var(--text)] transition-colors">
          {title}
        </h3>
        <p className="text-[var(--text-muted)] text-sm leading-relaxed flex-grow">
          {description}
        </p>
        <div className="mt-4 flex items-center gap-2 text-amber-400 text-sm font-medium">
          <span>Go</span>
          <ArrowRight className="w-4 h-4 group-hover:translate-x-1 transition-transform" />
        </div>
      </div>
    </Link>
  )
}

export default function LandingPage() {
  return (
    <div className="page-bg">
      <div className="relative z-10 max-w-6xl mx-auto px-4 sm:px-6 py-12 sm:py-20">
        {/* Hero */}
        <header className="text-center mb-16 sm:mb-20">
          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-amber-500/10 border border-amber-500/20 text-amber-400/90 text-xs font-semibold uppercase tracking-wider mb-6">
            <Sparkles className="w-3.5 h-3.5" />
            Synthetic assets & perpetuals
          </div>
          <h1 className="text-4xl sm:text-5xl md:text-6xl font-black tracking-tight text-gradient-hero mb-4">
            Equinox
          </h1>
          <p className="text-lg sm:text-xl text-[var(--text-muted)] max-w-2xl mx-auto mb-8">
            Mint and redeem synthetic stocks (sTSLA, sAAPL) with USDC. Trade perpetuals{' '}
            <span className="text-amber-400 font-medium">gaslessly</span> via Yellow Network.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-4 text-sm">
            <span className="flex items-center gap-2 text-[var(--text-subtle)]">
              <Shield className="w-4 h-4 text-emerald-500" />
              On-chain vault & oracles
            </span>
            <span className="text-[var(--border-strong)]">·</span>
            <span className="flex items-center gap-2 text-[var(--text-subtle)]">
              <Zap className="w-4 h-4 text-amber-400" />
              Yellow state channels
            </span>
          </div>
        </header>

        {/* Feature grid */}
        <section className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
          {FEATURES.map((feature, i) => (
            <FeatureCard key={feature.href} {...feature} index={i} />
          ))}
        </section>

        {/* Footer */}
        <footer className="mt-20 text-center">
          <p className="text-xs text-[var(--text-subtle)] font-medium tracking-wide">
            Built on Sepolia · Yellow Network · Chainlink oracles
          </p>
        </footer>
      </div>
    </div>
  )
}
