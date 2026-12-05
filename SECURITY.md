# Security Policy & Architecture Invariants

HushSend (`hush-links`) is non-custodial escrow payout infrastructure on Solana. This document defines the security boundaries enforced across the Anchor smart contract, client SDK, and gasless relayer.

## 1. Non-Custodial Escrow Invariants

- **PDA Authority Isolation:** Escrowed SOL and SPL tokens are held in Program Derived Addresses seeded by `["hush_link", claim_pubkey]`.
- **Signature-Gated Settlement:** Funds can only move through two on-chain paths:
  1. **Claim:** Requires a valid Ed25519 signature from `claim_authority` matching the PDA seed.
  2. **Recall:** Requires a valid signature from the original `maker` wallet.
- **No Admin Override:** HushSend operators and the gasless relayer have zero authority to freeze, redirect, or sweep escrowed funds.

## 2. Browser Fragment Key Isolation

- **Zero-Knowledge Server Boundary:** Ephemeral claim secrets are placed strictly inside the URL `#fragment` (`https://hushsend.site/c/<pda>#<secret>`). Browsers do not transmit URL fragments in HTTP requests.
- **Referrer Suppression:** The web application serves `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and `X-Frame-Options: DENY` on all routes so path identifiers do not leak through `Referer` headers or framing.
- **No Server-Side Key Storage:** Neither `/api/claim` nor the database stores claim private keys, link secrets, or recipient IP logs.

## 3. Two-Channel HKDF Split Keys

- **Out-of-Band Key Splitting:** In `two_channel` mode, the claim URL fragment carries `#2c.<secretA>` while the sender delivers `Secret B` over a separate channel.
- **Client-Side Derivation:** Both secrets are combined locally in the browser using `HKDF-SHA256` to derive the Ed25519 `claim_authority` keypair. Compromising a single channel is insufficient to claim funds.

## 4. Relayer Protections (`solana-relayer-guard`)

The `/api/claim` endpoint sponsors network fees without taking custody of user funds and enforces the following controls before signing:

- **Strict Transaction Inspection:** Accepts only legacy transactions containing bounded `ComputeBudget` instructions and a single `claim_sol_link` or `claim_spl_link` instruction matching the deployed `PROGRAM_ID` and 8-byte Anchor discriminator.
- **Fee-Payer Isolation:** Verifies `tx.feePayer` equals the relayer public key and rejects any instruction passing the relayer key as `claim_authority` or an unauthorized writable account.
- **Pre-RPC Signature Check:** Validates the `claim_authority` Ed25519 signature locally before making RPC lookups or acquiring database locks.
- **SPL Mint Allowlist:** Sponsors SPL token claims only for explicitly allowlisted mints.
- **Atomic SQLite WAL Guard:** Enforces global, per-IP, and per-link rate limits, a minimum SOL float floor, and two-phase spend reservations with crash-safe reconciliation locks.

## Reporting a Vulnerability

If you discover a vulnerability in the Anchor program, TypeScript SDK, or relayer guard, please report it privately before public disclosure:

- **GitHub Security Advisories:** https://github.com/jkt11/hush-links/security/advisories/new
- **Telegram:** https://t.me/jkvt11
