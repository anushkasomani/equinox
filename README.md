# equinox — Synthetic Assets & Perpetuals

A full-stack protocol for **on-chain synthetic assets** (mint/redeem sTSLA, sAAPL) and **off-chain perpetuals** via a **Yellow Network state channel**.

---

## Table of Contents

- [Overview](#overview)
- [Repository Layout](#repository-layout)
- [Architecture Summary](#architecture-summary)
- [Mint & Redeem (Vault)](#mint--redeem-vault)
- [Trading (Yellow Channel)](#trading-yellow-channel)
- [Yellow Architecture (Deep Dive)](#yellow-architecture-deep-dive)
- [Yellow Architecture Flowchart](#yellow-architecture-flowchart)
- [Quick Start](#quick-start)

---

## Overview

| Layer | Description |
|-------|-------------|
| **Mint / Redeem** | Users deposit USDC into the **Vault** to mint synthetic tokens (sTSLA, sAAPL) or redeem them for USDC. Hedging is pushed to the PerpEngine. |
| **Yellow Channel** | **Yellow Backend** (Node) holds an off-chain balance ledger and position engine; trades are applied instantly and state is synced to **Yellow Network** (ClearNode, Nitrolite, app sessions). Settlement batches run periodically (funding, close session, reopen). |

The **Yellow** path gives fast, gasless trading with the same economic model (fees, leverage, funding) while the canonical state lives in Yellow’s Nitrolite app sessions.

---

## Repository Layout

```
hackm/
├── frontend-V1/          # Next.js app: Mint, Redeem, Trade Yellow, Liquidity
├── new-cont/             # Solidity: Vault, PerpEngine, LiquidityPool, Oracles
├── yellowB/              # Yellow backend: API, engine, Yellow client
└── README.md             # This file
```

- **frontend-V1**: `/mint`, `/redeem`, `/trade-yellow` (Yellow channel), `/liquidity`.
- **new-cont**: Vault (mint/redeem), PerpEngine (perp logic), oracles, pool.
- **yellowB**: Express API, balance ledger, positions DB, trading engine, oracle, settlement loop, Yellow WebSocket client (Nitrolite).

---

## Architecture Summary

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                              FRONTEND (Next.js)                              │
│  /mint  │  /redeem  │  /trade-yellow (Yellow API)  │  /liquidity             │
└────┬──────────┬──────────────────────────────┬─────────────────────────────┘
     │          │                              │
     ▼          ▼                              ▼
┌─────────┐ ┌─────────┐            ┌─────────────────────────┐
│  Vault  │ │  Vault  │            │ Yellow Backend (yellowB) │
│ (mint)  │ │(redeem) │            │ • Balance ledger          │
│         │ │         │            │ • Positions DB            │
└────┬────┘ └────┬────┘            │ • Trading engine          │
     │           │                 │ • Oracle (prices)         │
     │           │                 │ • Settlement (funding)    │
     ▼           ▼                 │ • Yellow client (WS)     │
┌─────────────────────────────────────┐           └────────────┬──────────────┘
│         Sepolia (Chain)              │                        │ submit_app_state
│  USDC, Vault, PerpEngine, Pool      │                        │ close_app_session
└─────────────────────────────────────┘                        ▼
                                                    ┌─────────────────────────┐
                                                    │ Yellow Network           │
                                                    │ ClearNode (WS)            │
                                                    │ Nitrolite • App Sessions  │
                                                    └─────────────────────────┘
```

---

## Mint & Redeem (Vault)

**Purpose:** Users get synthetic exposure (sTSLA, sAAPL) by depositing USDC; redeeming burns synthetics and returns USDC.

### Mint flow

1. User approves USDC and calls **Vault.openPosition(assetType, numofShares)**.
2. Vault computes: total USDC to collect, mint fee, **buffer collateral** (user’s 10%), **hedge collateral** (sent to perp).
3. Vault pulls USDC from user, mints synthetic tokens to user, sends mint fee to fee receiver.
4. Vault calls **PerpEngine.openVaultHedge(assetType, hedgeCollateral)** to hedge the new exposure.

### Redeem flow

1. User calls **Vault.redeemStock(assetType, stockToRedeem)** (or **redeemVault** for a specific vault slot).
2. Vault computes redemption value in USDC, redemption fee (from Chainlink vs DEX price), and pays user (USDC) and fee receiver.
3. User’s synthetic balance is burned (handled by the asset contract / vault logic).

**Contracts:** `new-cont/contracts/Vault.sol` (openPosition, redeemStock, redeemVault). Frontend: `frontend-V1/app/mint/page.tsx`, `frontend-V1/app/redeem/page.tsx`.

---

## Trading (Yellow Channel)

Trading is done via the **Yellow Channel**: users deposit USDC once (on-chain tx), then open/increase/reduce/close positions through the **Trade ⚡ Yellow** UI. The **Yellow Backend** (yellowB) holds an off-chain balance ledger and position engine; the same fee and leverage logic as the on-chain PerpEngine is mirrored off-chain, and state is synced to **Yellow Network** via Nitrolite (app sessions, submit_app_state, close_app_session). Settlement runs periodically (funding, submit final state, close session, reopen).

---

## Yellow Architecture (Deep Dive)

The **Yellow** path is a state-channel layer: the backend is the authority for balances and positions; Yellow Network stores signed app state and supports settlement.

### Components

| Component | Role |
|-----------|------|
| **Frontend (trade-yellow)** | Connects wallet, deposits USDC (tx), then calls Yellow backend API for open/increase/reduce/close and reads positions/balance. |
| **Yellow Backend (yellowB)** | Express server: balance ledger, positions DB, trading engine, oracle, settlement loop, Yellow WebSocket client. |
| **Balance ledger** | Per-user balances (deposit → free; open → lock; close/reduce → unlock + PnL/fees). Stored in `yellowB/data/balances.json`. |
| **Positions DB** | All open positions (user, asset, size, margin, entry price, direction). Stored in `yellowB/data/positions.json`. |
| **Trading engine** | Validates intents, applies open/increase/reduce/close, updates ledger and positions, runs fees (open/close/borrowing) and liquidation checks. Same economics as PerpEngine. |
| **Oracle** | Fetches mark prices (e.g. Alpha Vantage) for TSLA, AAPL, ETH, BTC; used for execution and funding. |
| **Settlement loop** | Timer (e.g. 5 min): compute funding rates, apply funding (and borrowing) fees, build final **PsiXAppState**, submit to Yellow, **close_app_session**, then **ensureAppSession** again. |
| **Yellow client** | WebSocket to **ClearNode**; auth; **payment channel** (ensureChannel); **app session** (ensureAppSession, createAppSession); **submit_app_state** / **close_app_session** (Nitrolite RPC). |

### Data flow (Yellow)

1. **Bootstrap**
   - Backend starts → load positions and balance ledger from disk.
   - Connect to Yellow (WS) → authenticate → ensure payment channel → get config (broker) → ensure app session → **rehydrateFromClearNode** (optional: restore positions from last ClearNode session).

2. **Deposit**
   - User sends USDC to the backend’s wallet on Sepolia.
   - User (or frontend) calls `POST /yellow/deposit` with `user` and `txHash`.
   - Backend verifies the USDC transfer and credits the user in the balance ledger (no Yellow RPC here).

3. **Trade**
   - Frontend calls e.g. `POST /trade/open` or `POST /trade/close` with user, asset, size, margin, direction, etc.
   - Engine executes the trade (ledger + positions).
   - After a successful trade, backend builds **PsiXAppState** (positions + globalNetDelta + totalMarginLocked), serializes it, and calls **submit_app_state** over the Yellow client so ClearNode has the latest state.

4. **Settlement**
   - On a fixed interval, settlement runs: funding (and borrowing) fees applied, final **PsiXAppState** built, **submit_app_state** then **close_app_session** (finalize on Yellow), then **ensureAppSession** so the next trades have an open session.

5. **Rehydration**
   - On startup (or when needed), backend asks Yellow for app sessions, finds the latest session with `session_data`, deserializes **PsiXAppState**, and merges positions into the local DB (ClearNode as source of truth for those positions).

### PsiXAppState (Yellow payload)

- **version** – Monotonic counter.
- **positions** – List of entries (user, asset, sizeUsd, entryPrice, isLong, hash).
- **globalNetDelta** – Per-asset long/short/net USD (for funding and risk).
- **totalMarginLocked** – Sum of margin in open positions.
- **positionCount** – Number of positions.

This is the state that gets signed (session key) and sent in **submit_app_state** and optionally in **close_app_session**.

---

## Yellow Architecture Flowchart

End-to-end flow from user deposit and trading to Yellow and back:

```mermaid
flowchart TB
    subgraph User["👤 User"]
        A[Connect Wallet]
        B[Send USDC to Backend Wallet]
        C[Trade Yellow UI]
    end

    subgraph Frontend["🖥️ Frontend (Next.js)"]
        D[POST /yellow/deposit]
        E["POST /trade/open | increase | reduce | close"]
        F[GET /positions/:user, /yellow/balance/:user]
    end

    subgraph YellowBackend["🟡 Yellow Backend (yellowB)"]
        G[Verify USDC tx]
        H[Balance Ledger]
        I[Trading Engine]
        J[Positions DB]
        K[Oracle]
        L[Settlement Loop]
        M[Yellow Client]
    end

    subgraph YellowNetwork["🌐 Yellow Network"]
        N[ClearNode WebSocket]
        O[Nitrolite: Payment Channel]
        P[App Session]
        Q[submit_app_state]
        R[close_app_session]
    end

    A --> C
    B --> D
    C --> E
    C --> F

    D --> G
    G --> H
    E --> I
    I --> H
    I --> J
    I --> K
    L --> I
    L --> M
    I --> M

    M --> N
    N --> O
    N --> P
    M --> Q
    L --> R
    Q --> P
    R --> P
```

**Yellow backend internal flow (trade + settlement):**

```mermaid
flowchart LR
    subgraph Request["API Request"]
        R1[POST /trade/open]
        R2[POST /trade/close]
    end

    subgraph Engine["Trading Engine"]
        V[Validate Intent]
        O[Execute Open/Increase/Reduce/Close]
        B[Update Balance Ledger]
        P[Update Positions DB]
    end

    subgraph StateSync["State → Yellow"]
        S[Build PsiXAppState]
        T[serializeAppState]
        U[submit_app_state]
    end

    subgraph Settlement["Settlement Loop (periodic)"]
        F[Compute Funding Rates]
        A[Apply Funding + Borrowing Fees]
        D[Build Final PsiXAppState]
        C[submit_app_state]
        E[close_app_session]
        N[ensureAppSession]
    end

    R1 --> V
    R2 --> V
    V --> O
    O --> B
    O --> P
    O --> S
    S --> T
    T --> U

    F --> A
    A --> D
    D --> C
    C --> E
    E --> N
```

**Yellow client lifecycle (connection and sessions):**

```mermaid
sequenceDiagram
    participant Server as Yellow Backend
    participant Client as Yellow Client
    participant WS as ClearNode (WebSocket)
    participant Nitrolite as Nitrolite

    Server->>Client: initYellowClient()
    Client->>WS: connect()
    WS-->>Client: open
    Client->>WS: auth_request
    WS-->>Client: auth_challenge
    Client->>WS: auth_verify (EIP-712)
    WS-->>Client: auth_verify success

    Client->>WS: get_channels
    WS-->>Client: channels list
    alt No channel / insufficient
        Client->>WS: create_channel / resize_channel
        WS-->>Client: channel_created
    end

    Client->>WS: get_config
    WS-->>Client: broker address

    Client->>WS: get_app_sessions
    WS-->>Client: app_sessions list
    alt No open app session
        Client->>WS: create_app_session (psiX-perps, participants, weights)
        WS-->>Client: app_session_id
    end

    loop On every successful trade
        Server->>Client: submitAppState(sessionData)
        Client->>WS: submit_app_state (session_data = PsiXAppState JSON)
        WS-->>Client: ok, version
    end

    loop Settlement interval (e.g. 5 min)
        Server->>Client: submitAppState(finalState)
        Client->>WS: submit_app_state
        Server->>Client: closeAppSession(finalState)
        Client->>WS: close_app_session
        Client->>WS: ensureAppSession() → create_app_session if needed
    end
```

---

## Quick Start

### Prerequisites

- Node 18+
- Sepolia RPC (e.g. Alchemy)
- For Yellow: `PRIVATE_KEY`, `ALCHEMY_RPC_URL`, optional `CLEARNODE_WS_URL`

### 1. Contracts (Sepolia)

```bash
cd new-cont
npm install
# Configure .env / hardhat.config for Sepolia, then:
npx hardhat run scripts/deploy-sepolia.js
# Record Vault, PerpEngine, LiquidityPool, USDC addresses
```

### 2. Yellow backend

```bash
cd yellowB
npm install
cp .env.example .env   # set PRIVATE_KEY, ALCHEMY_RPC_URL, PORT, etc.
npm run build
npm start
# Server runs on PORT (default 3001); connects to Yellow and starts settlement loop
```

### 3. Frontend

```bash
cd frontend-V1
npm install
# In .env.local set NEXT_PUBLIC_YELLOW_API=http://localhost:3001 and contract addresses
npm run dev
# Open http://localhost:3000 — Mint, Redeem, Trade Yellow, Liquidity
```

### 4. Using Trade Yellow

1. Connect wallet on `/trade-yellow`.
2. Deposit: Send USDC to the backend wallet (see UI), then submit `POST /yellow/deposit` with your address and `txHash` (or use the deposit form if implemented).
3. Open/increase/reduce/close positions via the UI; backend updates the ledger and positions and pushes state to Yellow via **submit_app_state**.

---

## Summary

- **Mint/Redeem**: Vault on Sepolia; USDC in → synthetics out (or vice versa); hedge via PerpEngine.
- **Yellow**: Trading via Yellow Channel only. Off-chain balance ledger + position engine in yellowB; same economics as PerpEngine; state synced to Yellow via Nitrolite (app sessions, submit_app_state, close_app_session); periodic settlement (funding, close session, reopen). The flowcharts above capture the Yellow architecture and lifecycle.
