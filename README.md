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
```

Use `createHushClient()` with `rpcUrl` (or a custom `Connection`), a `LinkSigner` (`publicKey` and `signTransaction`), and optional relayer settings (`relayerUrl`, `relayerTimeoutMs`, `baseUrl`).

```ts
import {
  createHushClient,
  HushRelayerError,
  type LinkSigner,
} from "@hushsend/sdk";

const signer: LinkSigner = {
  publicKey: walletPublicKey,
  signTransaction: (tx) => signWithWallet(tx),
};

const client = createHushClient({
  rpcUrl: "https://api.devnet.solana.com",
  signer,
  relayerUrl: "/api/claim",
  relayerTimeoutMs: 15_000,
  baseUrl: "https://hushsend.site",
});

const created = await client.create({
  asset: "SOL",
  amount: "0.25",
  ttlSeconds: 3600,
  mode: "two_channel",
});

try {
  const claimed = await client.claim({
    claimUrl: created.claimUrl,
    recipient: recipientPublicKey,
    secretB: created.secretB,
  });
  console.log("Claimed signature:", claimed.signature);
} catch (err) {
  if (err instanceof HushRelayerError) {
    console.error("Relayer error:", err.code, err.status, err.linkPda, err.message);
  } else {
    throw err;
  }
}
```

`HushRelayerError` exposes `code` (`TIMEOUT_BEFORE_SUBMIT`, `SUBMISSION_OUTCOME_UNKNOWN`, `RELAYER_REJECTED`, or `INVALID_RELAYER_RESPONSE`), optional `linkPda`, and optional HTTP `status`.

### Batch Payouts & Bulk Recall

`client.createBatch()` and `client.recallBatch()` pack multi-recipient payouts across transactions using deterministic PDA derivation from `(maker, batchId, index)`:

- **Idempotent resume across non-atomic chunks:** Large batches span multiple transactions and are not atomic across chunks. Re-running with the same `batchId` skips PDAs already funded on-chain (`skipExisting: true` by default).
- **Transaction v1 & Legacy packing:** Automatically chunks instructions within account (`64`) and byte budgets—defaulting to `1,232`-byte legacy transactions for wallet compatibility, with opt-in `transactionVersion: "v1"` (`4,096` bytes, `0x81` wire envelope) for high-density server-side payouts.
- **Eligible bulk recall:** `recallBatch()` checks each derived PDA on-chain and sweeps only active or expired unclaimed escrows owned by the maker, safely skipping already-claimed or uncreated indices.
- **Keep claim URLs out of logs:** Each item`s `claimUrl` embeds its secret in the URL `#fragment`—route it directly to the recipient and redact `#fragment` before writing to stdout or application logs.

```ts
const batch = await client.createBatch({
  batchId: "sprint-42-payouts",
  defaultAsset: "USDC",
  defaultTtlSeconds: 14 * 86400,
  items: [
    { amount: "250" },
    { amount: "100" },
    { amount: "50", mode: "two_channel" },
  ],
});

// Recall any unclaimed links from that batch
const recalled = await client.recallBatch({
  batchId: "sprint-42-payouts",
  count: batch.items.length,
});
```

### Running the End-to-End Devnet Quickstart

`examples/quickstart.ts` executes a full USDC lifecycle against Solana Devnet (creates a `1.00` USDC escrow, claims gaslessly to a `0 SOL` recipient via `https://hushsend.site/api/claim`, verifies net settlement and PDA closure, and recalls a second link).

Prerequisites for the maker wallet:
- Devnet SOL for transaction fees and temporary escrow rent.
- An initialized Devnet USDC Associated Token Account (`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`) holding at least `2.00` USDC:

```bash
spl-token create-account 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU \
  --owner ~/.config/solana/devnet-deployer.json \
  --url devnet
```

Run the walkthrough (defaults to `~/.config/solana/devnet-deployer.json` and `https://api.devnet.solana.com`):

```bash
MAKER_KEYPAIR_PATH=~/.config/solana/devnet-deployer.json \
SOLANA_RPC_URL=https://api.devnet.solana.com \
bun run examples/quickstart.ts
```

Optional overrides: `HUSHSEND_BASE_URL` (default `https://hushsend.site`) and `HUSHSEND_RELAYER_URL` (default `<HUSHSEND_BASE_URL>/api/claim`).

See `examples/ai-agent/create-and-claim.ts`, `examples/ai-agent/mcp-tool.ts`, `examples/tournament-prizes/payout.ts`, and `examples/batch-payouts/batch.ts` for full runnable scripts.

---

## AI Agent Payout MCP Server (`@hushsend/mcp-server`)

Standalone `stdio` MCP server (`packages/mcp-server`) for creating and verifying gasless USDC claim links with bounded per-link and per-session spend caps.

- **Tools:** `create_usdc_claim_link`, `verify_claim_link`, `check_relayer_health`
- **Spend caps:** `HUSHSEND_MCP_MAX_PER_LINK_USDC` (default `10`), `HUSHSEND_MCP_MAX_SESSION_USDC` (default `50`)

Run directly via `npx` (requires Node.js `>=22.5.0` for built-in atomic SQLite `SpendGuard` persistence):

```json
{
  "mcpServers": {
    "hushsend": {
      "command": "npx",
      "args": ["-y", "@hushsend/mcp-server"],
      "env": {
        "HUSHSEND_PAYER_KEYPAIR_PATH": "/path/to/payer-keypair.json",
        "SOLANA_RPC_URL": "https://api.devnet.solana.com",
        "HUSHSEND_MCP_MAX_PER_LINK_USDC": "10",
        "HUSHSEND_MCP_MAX_SESSION_USDC": "50"
      }
    }
  }
}
```

---

## Security & Relayer Hardening

- **Non-Custodial Escrow:** Funds sit in `hush_links` PDAs verified on-chain against `claim_authority` (claims) or `maker` (recalls). Operators cannot freeze or redirect funds.
- **Client-Side Secrets:** URL `#fragment` keys and `Secret B` stay in the client and never hit `/api/claim`.
- **Relayer Guard:** `/api/claim/route.ts` checks program ID, discriminators (`claim_link`, `claim_spl_link`, `claim_confidential_link`), `ComputeBudget`, mint allowlist, confidential proof context accounts, and simulation, backed by `solana-relayer-guard` (SQLite WAL rate limits, float floor, and multi-step spend tracking).
- **Passkey Smart-Wallet Sponsorship (`/api/wallet/sponsor`):** Sponsors LazorKit V2 WebAuthn (`secp256r1`) smart-wallet initialization, bounded session-key transfers, and backup passkey authority enrollment after verifying program ID and instruction allowlists.

## Open-Core Architecture & Public-Good Boundary

HushSend is open-source, non-custodial payout infrastructure for Solana. Every primitive required to build, verify, settle, or self-host non-custodial payouts is published under the MIT license without dependency on hosted services, while `hushsend.site` operates optional managed convenience infrastructure on top:

| Layer | License / Availability | Scope |
| :--- | :--- | :--- |
| **Escrow Protocol (`contracts/programs/hush_links`)** | Open Source (MIT) | Anchor PDA escrow, claim authority checks, expiry/recall, and Token-2022 confidential CPI |
| **Core SDK & MCP Server (`@hushsend/sdk`, `@hushsend/mcp-server`)** | Open Source (MIT) | Link creation, batch payouts, two-channel claim codes, and AI agent payout tooling |
| **Self-Hosted Relayer & Guard (`src/app/api/claim`, `solana-relayer-guard`)** | Open Source (MIT) | Reference gasless relayer, SQLite WAL spend/rate caps, and simulation verification |
| **Client Claim & Integration Interfaces** | Open Source (MIT) | Browser fragment/code settlement, open-claim flows, and pluggable social/off-ramp/delivery interfaces |
| **Hosted Relayer & Managed Services (`hushsend.site`)** | Optional Commercial Service | Hosted gas sponsorship (`0%` protocol fee), managed notifications, and enterprise payout orchestration |

## Implementation Status & Roadmap

| Component | Status | Notes |
| :--- | :--- | :--- |
| **Core SOL & SPL Escrow (`create_link`, `claim_link`, `cancel_link`)** | Implemented on Devnet | Anchor PDA escrow with expiry and maker recall (`TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak`) |
| **TypeScript SDK (`@hushsend/sdk`)** | Implemented | Single links, batch payouts, two-channel claim codes, and confidential CPI helpers |
| **Guarded Gasless Relayer (`/api/claim` + `solana-relayer-guard`)** | Implemented | SQLite WAL spending caps, allowlists, compute-budget validation, and simulation |
| **MCP Server (`@hushsend/mcp-server`)** | Implemented | AI agent payout tooling with local spend-guard reservations |
| **Passkey Smart-Wallet Vaults (LazorKit V2)** | Implemented on Devnet | Non-custodial `secp256r1` passkey vaults, `/api/wallet/sponsor` gas sponsorship, session-scoped transfers, and backup passkey recovery |
| **Token-2022 Confidential Transfer CPI** | Devnet-Validated (Experimental) | End-to-end Anchor CPI verified on Devnet ([Verification Report](docs/confidential-devnet-verification.md)); hardening via stateful fuzzing and static analysis prior to Mainnet |
| **Mainnet Deployment, Off-Ramps & Social Claims** | Planned | Planned following invariant test coverage, static analysis, and capped-TVL Mainnet rollout |

### Delivery Phases

- **Phase 1 — Core Protocol & Relayer Infrastructure (Devnet Complete):** MIT-licensed Anchor escrow contracts, TypeScript SDK, MCP server, and `solana-relayer-guard` reference relayer.
- **Phase 2 — Browser Wallet & Off-Ramp Rails (Planned):** Client-side browser-wallet outbound transfer flows and pluggable open-source fiat off-ramp adapters.
- **Phase 3 — Social Claims & Mainnet Scale (Planned):** Non-custodial social-handle claim flows and Mainnet program deployment.
- **Phase 4 — Confidential Amounts Mainnet Hardening ([ADR-002](docs/ADR-002-confidential-payments.md)):** ZK proof validation hardening, fuzz testing, and capped Mainnet rollout of Token-2022 Confidential Balances (`claim_confidential_link`, `cancel_confidential_link`) currently validated on Devnet.

---

## Token-2022 Confidential Transfers (`is_confidential`)

HushSend supports Token-2022 Confidential Balance escrows on-chain (`hush_links`) and across `@hushsend/sdk`, `/api/claim`, `/c/[id]`, and `/recall`:

- **Anchor Vault & CPI Lifecycle (`contracts/programs/hush_links`):**
  - `create_confidential_link` initializes a confidential `HushLink` PDA (`is_confidential = true`) alongside a Token-2022 vault ATA.
  - `reallocate_confidential_vault`, `configure_confidential_vault`, and `apply_vault_pending_balance` manage the vault ATA's `ConfidentialTransferAccount` extension via PDA-signed CPI.
  - `claim_confidential_link` and `cancel_confidential_link` verify `claim_authority` or `maker` / expiry on-chain and execute a PDA-signed Token-2022 `ConfidentialTransfer` CPI (accepting the 3 ZK proof context state accounts in `remaining_accounts`).
- **SDK & Client Integration (`@hushsend/sdk`, `src/lib/confidential-client.ts`):**
  - `fetchHushLink()` decodes `isConfidential` and `mint` on `DecodedHushLink`.
  - `buildClaimConfidentialLinkIx()` and `buildCancelConfidentialLinkIx()` construct Borsh-encoded CPI instructions with the 3 proof context accounts.
  - `/c/[id]` and `/recall` detect confidential links (`isConfidential`), surface `pendingBalanceApplied` status, and guide recipients/makers through applying pending confidential balances (`applyPendingBalance`) to make claimed funds spendable.
- **Devnet CPI Verification (`experiments/confidential-mvp/src/anchor-cpi-demo.ts`):**
  - End-to-end Devnet harness demonstrating confidential mint creation, vault reallocation/configuration, deposit, pending balance application, CPI claim, and CPI recall. See [docs/confidential-devnet-verification.md](docs/confidential-devnet-verification.md) for deployment details, lifecycle verification, and PDA/vault closure semantics.

---

## Layout & Build

- `contracts/programs/hush_links` & `contracts/tests/hush_links.ts`: Anchor program and tests.
- `packages/sdk`: Standalone `@hushsend/sdk` TypeScript package (ESM/CJS + types).
- `packages/mcp-server`: Standalone `@hushsend/mcp-server` `stdio` MCP server for AI agent payouts.
- `src/app/` & `src/app/api/claim/route.ts`: Next.js UI (`/`, `/c/[id]`, `/recall`, `/info`) and gasless relayer.
- `src/lib/solana-relayer-guard/`: SQLite WAL concurrency and float-floor relayer guard.
- `src/lib/confidential-client.ts`: Client-side confidential link detection, proof-account helpers, and two-stage pending balance state helpers.
- `experiments/confidential-mvp/`: Token-2022 Confidential Balances and Anchor CPI end-to-end Devnet harness (`src/anchor-cpi-demo.ts`).
- `docs/`: Architecture decision records ([ADR-002](docs/ADR-002-confidential-payments.md)) and Devnet verification reports ([confidential-devnet-verification.md](docs/confidential-devnet-verification.md)).


### Local Setup & Tests

```bash
git clone https://github.com/jkt11/hush-links.git
cd hush-links
npm install
cp .env.example .env.local
npm test
npm run dev
```

For production builds, run `npm run build && npm run start` (requires Node.js 22+ for `node:sqlite`). For Anchor program builds and tests, run `anchor build && anchor test` inside `contracts/`.
