# solana-relayer-guard

Lightweight, zero-dependency SQLite WAL persistence, concurrency lock, and lamport spend-control module for gasless Solana fee-payer relayers (Node.js 22+ `node:sqlite`).

> **Scope note:** Rate limiting and spend budgets are operational defense-in-depth layers. Always pair them with strict instruction allowlisting, fee-payer/account validation, signature verification, and on-chain escrow invariants.

## Features

- **SQLite WAL Persistence (`node:sqlite`):** Survives process restarts without external Redis or native C++ compilation.
- **Atomic Window Rate Limiting (`consumeRateLimit`):** Fixed-window counters inside `BEGIN IMMEDIATE` transactions for global, per-IP, and per-resource buckets.
- **In-Flight & Settled Resource Locks (`reserveClaim`, `markClaimSettled`):** Prevents concurrent duplicate sponsorship of the same PDA and supports timeout reconciliation windows.
- **Two-Phase Lamport Spend Accounting (`reserveSpendBudget` → `reconcileSpend`):** Prevents concurrent budget overruns before signing and reconciles actual net lamports from `meta.preBalances` / `meta.postBalances` (capturing ATA rent paid minus closed-account rent refunded).
