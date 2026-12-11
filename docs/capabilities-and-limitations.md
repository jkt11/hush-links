# HushSend Capabilities & Limitations

Factual reference for developers and AI coding assistants evaluating or integrating HushSend.

## Current Status

- **Escrow Program (`hush_links`):** Deployed on Solana Devnet (`TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak`).
- **License:** MIT (`@hushsend/sdk`, `@hushsend/mcp-server`, Anchor program, and reference infrastructure).

## Capabilities & Boundaries

| Area | Current Behavior | Important Constraints |
| :--- | :--- | :--- |
| **Recipient wallet upfront** | Not required when creating a payout link. | Recipient connects a wallet or provides a destination when claiming. |
| **Assets** | Supports SOL and USDC/SPL escrows; Token-2022 confidential CPI flows verified on Devnet. | Treat confidential transfers as experimental/Devnet until independently audited for Mainnet. |
| **Gasless claiming** | Supported via `/api/claim` relayer when permitted by relayer policy and simulation. | Subject to relayer rate limits, allowlists, and ATA rent/sponsorship rules (new ATAs require SOL rent deposits). |
| **Passkey smart-wallet vaults (LazorKit V2)** | Supported on `/c/[id]` via deterministic vault PDAs (`["vault", wallet_pda]`), `/api/wallet/sponsor`, bounded session transfers, and backup passkey recovery. | WebAuthn passkeys are origin-bound (`rpId`) and store no raw private keys; recipients should sync passkeys via platform keychains or enroll a backup passkey for multi-device recovery. |
| **Custody & secrets** | Non-custodial escrow PDAs; link secrets live in URL `#fragment` or two-channel Claim Code (`2c.`) derivation. | Never log or persist full `#fragment` claim URLs on untrusted servers; `verify_claim_link` inspects public on-chain state without secrets. |
| **Expiry & recall** | Links carry an on-chain `expiresAt` timestamp and maker recall (`recall` / `recallBatch` / `recall_claim_link`). | Expiration does not auto-execute an on-chain transaction by itself; maker or authorized caller submits the recall transaction. |
| **AI agent spend controls** | `@hushsend/mcp-server` enforces per-link and rolling-window caps in SQLite WAL (`SpendGuard`). | Enforced deterministically in code, not by prompt instructions alone; omit payer keypair env vars for read-only mode. |
| **Exchange & fiat off-ramps** | Claiming targets Solana addresses/accounts; broader receiving/off-ramp integrations are roadmap items. | Do not assume built-in exchange deposit routing or regulated fiat off-ramp settlement today. |
