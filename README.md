# hush-links (`HushSend`)

Solana escrow program, gasless claim relayer, and TypeScript SDK for sending SOL or SPL tokens over a URL. Recipients claim into a fresh browser wallet, an existing Solana wallet, or an exchange deposit address without holding SOL for gas.

- **Live Devnet App:** https://hushsend.site
- **Devnet Program ID:** `TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak`
- **Fee Model:** `0.30%` on claim (`0.00005 SOL` or `$0.05 USDC` floor). Link creation and sender recall are free (`0%`).
- **License:** MIT

## How It Works

1. **Escrow Creation:** The sender generates an ephemeral Ed25519 claim keypair in the browser, derives the escrow PDA from `["hush_link", claim_pubkey]`, and locks SOL or SPL tokens into the vault.
2. **Client-Side Secret:** The secret never touches the backend. It stays in the URL `#fragment`, which browsers omit from HTTP requests.
3. **Two Key Modes:**
   - **Standard Link:** A single 256-bit secret in `#<secret>` derives the claim signer directly.
   - **Two-Channel Link:** Two 128-bit secrets are generated client-side. `Secret A` goes into the URL fragment (`#2c.<secretA>`), and `Secret B` is shared over a separate channel. At claim time, the browser combines both via `HKDF-SHA256` to reconstruct the Ed25519 signer.
4. **Gasless Settlement:** The recipient signs the claim transaction with the derived `claim_authority` keypair (binding the destination address in the signed transaction message) and submits it to `/api/claim`. The relayer attaches `feePayer`, simulates, and broadcasts.
5. **Recall & Expiry:** Unclaimed links can be closed by the sender at any time via `/recall`, or by anyone after `expires_at`, returning principal and account rent to the maker.

## Repository Layout

- `contracts/programs/hush_links`: Anchor program for SOL and SPL link creation, Ed25519 claim verification, fee splits, expiry checks, and sender cancellation.
- `contracts/tests/hush_links.ts`: Anchor integration tests.
- `src/lib/hush-links.ts`: TypeScript SDK for secret generation, HKDF-SHA256 two-channel key derivation, PDA derivation, and instruction builders.
- `src/app/api/claim/route.ts`: Fee-payer relayer with discriminator checks, ComputeBudget caps, SPL mint allowlisting, rate limits, and simulation.
- `src/app/`: Next.js app for creating links (`/`), claiming (`/c/[id]`), and recalling (`/recall`).
- `examples/ai-agent/`: CLI and MCP server tools for programmatic link creation and claiming.

## Build & Run

    cd contracts && npm install && anchor build && anchor test --provider.cluster localnet --skip-build
    cd ~/apps/veil && npm install && npm run build && npm run start
