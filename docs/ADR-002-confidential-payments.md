# ADR-002: Confidential Payment Amounts via Token-2022 Confidential Balances

- **Status:** Proposed (Standalone Technical MVP Phase)
- **Scope:** Opt-in confidential payment capability alongside standard SPL / SOL claim links

## 1. Overview & Positioning

HushSend provides claimable payments on Solana that separate recipient identity from escrow creation, support gasless settlement for `0 SOL` recipients, and introduce optional payment amount confidentiality through Solana's native Token-2022 Confidential Balances extension.

Rather than replacing existing SPL payouts or building an opaque mixer, HushSend extends its non-custodial escrow architecture incrementally:

1. **Recipient unlinkability at escrow creation:** Senders lock funds against an ephemeral Ed25519 claim keypair without knowing or publishing the recipient's wallet address upfront. *(Note: Once a claim executes, transaction timing, escrow addresses, and settlement activity remain observable on the public ledger.)*
2. **Gasless settlement:** A guarded relayer sponsors transaction fees so recipients with `0 SOL` can claim funds without requiring a prior traceable funding transfer.
3. **Optional confidential amounts:** Encrypted token balances and transfers via Token-2022 Confidential Balances (Twisted ElGamal encryption plus zero-knowledge equality and range proofs), with optional mint-level auditor visibility where configured.

Standard SOL and SPL payouts remain fully supported; confidentiality is introduced as an additive capability rather than a requirement for every transaction.

---

## 2. Preserving Core UX Flows

A primary design requirement is preserving HushSend's two-sided zero-friction UX:

1. **Sender does not need the recipient's wallet address upfront:**
   - The sender generates an ephemeral Ed25519 claim keypair, derives the escrow PDA (`["hush_link", claim_pubkey]`), configures the escrow PDA's Token-2022 account for Confidential Balances, and funds it via a confidential transfer from the sender's existing confidential available balance.
   - Shareable claim URLs (`#<secret>`) and two-channel Claim Codes (`#2c.<secretA>` + `Secret B`) work identically to standard links.
2. **Recipient does not need a pre-configured wallet before receiving a link:**
   - **Confidential Claim Mode (Browser / Mobile Wallet):** When a recipient opens a claim link and connects or generates a wallet with `0 SOL`, the claim client derives deterministic ElGamal/AES keys from a wallet signature and submits account creation (`CreateAssociatedTokenAccount`), `ConfigureAccount`, `ApplyPendingBalance`, and confidential `Transfer` instructions to `/api/claim`. The relayer sponsors account creation, rent, and proof context execution.
   - **Public Settlement Fallback Mode (Exchanges / Legacy Wallets):** If the recipient claims into an exchange deposit address or wallet that does not support Confidential Balances, the escrow PDA executes `ApplyPendingBalance` followed by `Withdraw` into the recipient's standard token account. This preserves universal destination compatibility while revealing the withdrawn amount only at that final withdrawal step.

---

## 3. Technical Constraints & Architectural Decisions

### A. Legacy SPL USDC Compatibility (No Custom Wrapped Stablecoin)
- The Token-2022 Confidential Balances extension must be initialized at mint creation and cannot be added retroactively to the legacy SPL Token USDC mint.
- HushSend will **not** issue a proprietary HushSend-branded wrapped USDC token (avoiding issuer custody, liquidity fragmentation, and redemption risk).
- Standard SPL USDC and SOL continue operating via the existing v1 escrow flow, while Confidential Mode supports native Token-2022 mints created with the Confidential Balances extension (including third-party Token-2022 assets configured with `auto` account approval or compatible issuer approval).

### B. End-to-End Confidential Escrow Funding
- Converting public tokens into a confidential balance (`Deposit`) exposes the deposited amount on-chain.
- For genuine amount confidentiality during link creation, the sender must fund the escrow PDA via a **confidential transfer** from an already-funded confidential available balance. Recurring payout operators and AI agents pre-fund a confidential treasury balance once and issue multiple links without exposing individual link amounts.

### C. Pending vs. Available Balance States
- Incoming confidential credits land in `pending_balance` and must be applied via `ApplyPendingBalance` before they can be transferred or withdrawn.
- This dual-state accounting prevents newly arriving credits from causing stale balance state updates or conflicting concurrent operations, though it is a balance-state concurrency mechanism rather than a general transaction-ordering or adversarial-interference shield.

### D. Auditor Key Trust Model
- Token-2022 allows a mint's Confidential Balances authority to configure an optional global **auditor ElGamal public key**, encrypting every confidential transfer amount for that mint under the auditor key alongside the transacting parties.
- **Operational & trust boundaries:**
  - An auditor key grants broad read decryption over confidential transfer amounts for that mint, rather than full accounting visibility across unrelated wallets or external activity.
  - Rotating the auditor key applies only to future transfers; historical transfers remain encrypted under whichever auditor key was active when they executed, requiring secure retention of old auditor secret keys for historical audits.

---

## 4. Standalone Technical MVP Scope

Before modifying `contracts/programs/hush_links`, confidential payments will be validated in an isolated prototype (`experiments/confidential-mvp`) using Solana's high-level confidential transfer instruction plan helpers (`getConfidentialTransferInstructionPlan` / `solana-zk-sdk`):

1. **Test Mint Creation:** Initialize a Token-2022 mint on Devnet/localnet with `ConfidentialTransferMint` (`auto` approve policy) and an optional auditor ElGamal keypair.
2. **Confidential Account Setup & Funding:** Configure sender and escrow PDA accounts (`ConfigureAccount`), fund sender confidential balance (`Deposit` + `ApplyPendingBalance`), and execute a confidential transfer into the escrow PDA.
3. **Gasless Confidential Claim:** Measure compute units, proof context account rent (`VerifyZeroCiphertext`, `VerifyCiphertextCommitmentEquality`, `VerifyBatchedRangeProofU128`), and relayer sponsorship boundaries for a `0 SOL` recipient.
4. **Confidential Recall:** Verify unclaimed funds can be returned confidentially from the escrow PDA to the maker without exposing the amount.
5. **Public Withdrawal Fallback:** Verify recipient `Withdraw` to a standard public balance when targeting non-confidential destinations.

**Exit Criterion:** Complete a full confidential lifecycle (`confidential fund -> escrow -> gasless confidential claim` and `confidential fund -> escrow -> confidential recall`) on Devnet/localnet without exposing the transfer amount on-chain, with deterministic proof account cleanup recovering temporary context-state rent.

## Escrow Authority & Key Architecture

### 1. Dual-Control Escrow (`escrow_pda` + `claim_secret`)
- **On-Chain Authority:** `escrow_pda` owns the escrow Token-2022 ATA and enforces claim-code hash, expiry, replay protection, and recall via `invoke_signed`.
- **Cryptographic Proof Keys:** Escrow ElGamal/AES keys derive deterministically from `claim_secret` (held by maker for recall; delivered to recipient via URL `#fragment` or claim code).
- **Client Proof Generation:** WASM (`@solana/zk-sdk` + `@solana-program/token-2022/confidential`) generates ZK proofs off-chain while Anchor controls state transitions.

### 2. Recipient Keys, Recall & Observer Visibility
- **Recipient Keys:** Derived from a wallet signature on `"HushSend Confidential Account v1"`. Exchange/public addresses settle via `Withdraw` after claim.
- **Sender Recall:** After expiry, maker derives escrow ElGamal/AES keys from `claim_secret`, generates `ConfidentialTransfer` proofs back to maker ATA, and calls Anchor recall.
- **Visibility Bounds:** `Deposit` (public -> shielded) and `Withdraw` (shielded -> public) expose amounts on-chain; confidential transfers and claims hide amounts on-chain.
