# Token-2022 Confidential Transfer CPI — Devnet Verification Report

## Deployment & Environment

| Parameter | Value |
| :--- | :--- |
| **Cluster** | Solana Devnet (`https://api.devnet.solana.com`) |
| **Program ID** | `TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak` |
| **Verified Upgrade Slot** | `531155752` |
| **Program Upgrade Authority** | `7h5NXsyuvGGYA43X64hddfAxhBFCrxmEgjxHGBpDE7hP` |
| **Token Program** | Token-2022 (`TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`) |
| **Verification Harness** | `experiments/confidential-mvp/src/anchor-cpi-demo.ts` |
| **On-Chain Implementation** | `contracts/programs/hush_links/src/lib.rs` (lines 295–584, 825–858) |

---

## Component Status vs. Roadmap

| Component | Status | Notes |
| :--- | :--- | :--- |
| **Core SOL & SPL Escrow (`create_link`, `claim_link`, `cancel_link`)** | Implemented on Devnet | Production-ready Anchor PDA escrow with expiry and maker recall |
| **TypeScript SDK (`@hushsend/sdk`)** | Implemented | Supports single links, batch payouts, claim codes, and confidential CPI helpers |
| **Guarded Gasless Relayer (`/api/claim` + `solana-relayer-guard`)** | Implemented | SQLite WAL spending caps, allowlists, compute-budget validation, and simulation |
| **MCP Server (`@hushsend/mcp-server`)** | Implemented | Agent payout tooling with local spend-guard reservations |
| **Token-2022 Confidential Transfer CPI** | Devnet-Validated (Experimental) | Full end-to-end Anchor CPI lifecycle verified on Devnet; pending external cryptographic audit before Mainnet |
| **Mainnet Deployment, Off-Ramps & Social Claims** | Planned | Scheduled following independent security review |

---

## Verified End-to-End Devnet Lifecycle (`anchor-cpi-demo.ts`)

`experiments/confidential-mvp/src/anchor-cpi-demo.ts` executes two full confidential escrow paths against `TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak` on Solana Devnet:

1. **Confidential Mint & Participant Setup**
   - Initializes a Token-2022 mint with the `ConfidentialTransferMint` extension (`auto_approve = true`) and configures Maker, Recipient, and Escrow Vault ATAs with deterministic ElGamal and AES-128 keys.
2. **Confidential Escrow Initialization (`create_confidential_link`)**
   - Derives the `HushLink` PDA (`seeds = [b"hush_link", claim_pubkey]`) and sets `link.is_confidential = true`.
   - Allocates and configures the PDA-owned `vault_ata` via `reallocate_confidential_vault` and `configure_confidential_vault` (forwarding the `PubkeyValidityProofData` context account via `invoke_signed`).
3. **Confidential Deposit & Vault Pending-Balance Settlement (`apply_vault_pending_balance`)**
   - Deposits encrypted tokens into the escrow `vault_ata` and invokes `apply_vault_pending_balance` via PDA-signed CPI so the vault's pending ciphertext becomes available for outbound confidential transfer.
4. **Recipient Claim Path (`claim_confidential_link`)**
   - Verifies `link.is_confidential`, `now <= link.expires_at`, `link.mint == Some(mint.key())`, and non-empty `confidential_transfer_ix_data`.
   - Executes `invoke_signed` against Token-2022 with `hush_link` PDA signer seeds and zero-knowledge range/equality proof context accounts (`ctx.remaining_accounts`), transferring `1_500_000` base units confidentially to `recipient_ata`.
   - Applies the recipient's pending balance (`ApplyPendingBalance`) and verifies decrypted final balance.
5. **Sender Recall Path (`cancel_confidential_link`)**
   - Verifies `link.is_confidential`, `link.mint == Some(mint.key())`, and `caller == link.maker || now > link.expires_at`.
   - Executes `invoke_signed` against Token-2022 with `hush_link` PDA signer seeds, returning `1_000_000` base units confidentially to `maker_ata`.
   - Applies the maker's pending balance (`ApplyPendingBalance`) and verifies decrypted final balance.

---

## Account Closure & Rent Recovery Architecture

Inspection of `ClaimConfidentialLink` (`lib.rs:825-842`) and `CancelConfidentialLink` (`lib.rs:845-858`) establishes exact rent behavior on settlement:

- **`HushLink` Escrow PDA (`close = maker`):** Both `claim_confidential_link` and `cancel_confidential_link` close the `HushLink` state PDA upon successful CPI settlement and refund its rent lamports directly to `maker`.
- **Token-2022 Confidential `vault_ata`:** `vault_ata` is passed to the Token-2022 `Transfer` CPI (`AccountMeta::new(vault_ata, false)`) and is **not** closed inside the transfer instruction. Under Token-2022 Confidential Balances rules, closing a confidential token account requires zeroing both available and pending encrypted balances (via `EmptyAccount` with a zero-balance proof) before calling `CloseAccount`. Vault ATA closure is therefore decoupled from the settlement transfer CPI.

---

## Reproducing the Devnet Verification

Run `npx tsx src/anchor-cpi-demo.ts` inside `experiments/confidential-mvp` with a funded Devnet payer keypair and access to a Devnet RPC endpoint supporting the ZK ElGamal Proof program.
