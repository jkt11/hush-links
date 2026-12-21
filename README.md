# HushSend (`hush-links`)

[![CI](https://github.com/jkt11/hush-links/actions/workflows/ci.yml/badge.svg)](https://github.com/jkt11/hush-links/actions/workflows/ci.yml)

Open-source (MIT) non-custodial escrow payout infrastructure on Solana.

HushSend provides a permissionless Anchor escrow primitive, TypeScript SDK, and guarded gasless relayer that let applications, payout operators, and AI agents send SOL or USDC via shareable links or pasteable Claim Codes without needing the recipient wallet address upfront. Recipients claim gaslessly (with 0 SOL for network fees) via `/api/claim` into any Solana wallet or compatible exchange deposit address, and senders can recall unclaimed funds at any time.

- **Live Devnet Reference App:** https://hushsend.site
- **Devnet Program ID:** `TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak`
- **Protocol Fee:** `0%` across link creation, gasless claim, recall, and self-hosted deployments (SPL links include a refundable sender-paid receiver ATA rent reserve so fresh recipient wallets claim without draining relayer SOL).
- **License:** MIT

---

## Why HushSend

Distributing payouts, rewards, or agent bounties on Solana still hits friction at the last mile:
1. **Unknown recipient addresses:** Senders often have a handle, session, or agent task ID rather than a Solana public key.
2. **Gas barrier for new recipients:** Receiving USDC into a fresh wallet fails when the recipient holds 0 SOL for rent or transaction fees.
3. **Link click hesitation:** Many users and automated workflows avoid clicking raw URLs in direct messages and prefer pasteable Claim Codes.

HushSend solves all three with a non-custodial Anchor escrow vault, client-side ephemeral claim keys, two-channel Claim Codes, and a guarded gasless relayer.

---

## How It Works

1. **Escrow Creation:** Sender generates an ephemeral Ed25519 claim keypair, derives the PDA from `["hush_link", claim_pubkey]`, and locks SOL or SPL tokens (plus a dynamic receiver ATA rent reserve for SPL links) in one transaction.
2. **Client-Side Secret:** The secret stays strictly in the URL `#fragment`, which browsers never transmit to HTTP servers.
3. **Two Key Modes:** Standard (`#<secret>`) or Two-Channel (`#2c.<secretA>` + `Secret B` combined client-side via `HKDF-SHA256`).
4. **Gasless Settlement:** Recipient signs with `claim_authority` and submits to `/api/claim` with zero SOL required.
5. **Recall & Expiry:** Unclaimed links close via `/recall` or after `expires_at`, returning 100% of locked funds, unused ATA rent reserves, and account rent to the maker.

---

## Integration Pattern: Embedded Payment Inbox

Applications with existing user accounts (forums, marketplaces, gaming communities, creator platforms) can use HushSend as a headless payout rail so users receive SOL and USDC without connecting or registering a Solana wallet first:

1. **Create Escrow:** On payout or tip, the host app calls `@hushsend/sdk` to lock funds into a `hush_links` Anchor PDA escrow.
2. **Store Metadata, Protect Authority:** The app stores payment references (ID, amount, sender, status) for its dashboard UI. Avoid storing plaintext bearer secrets in a shared database—deliver claim codes through the authenticated session or encrypt credentials at rest scoped to the recipient.
3. **In-App Claim:** The recipient opens their dashboard, clicks **Claim**, picks a destination Solana wallet, and settles gaslessly via `/api/claim` with zero SOL required.

HushSend remains recipient-identity-agnostic (no emails, handles, or phone numbers on-chain or in the escrow), while the host app keeps ownership of user accounts, notifications, and UI.

---

## TypeScript SDK Quickstart (`@hushsend/sdk`)

```bash
npm install @hushsend/sdk @solana/web3.js @solana/spl-token
