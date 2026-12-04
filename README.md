# HushSend (`hush-links`)

Non-custodial Pay-by-Link escrow on Solana. Send SOL or USDC to a claim link without needing the recipient wallet address up front. Recipients claim with zero gas via `/api/claim`.

- **Devnet Program ID:** `TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak`
- **Fee Model:** `0.30%` on claim (`0.00005 SOL` or `$0.05 USDC` floor). Creation and recall are free (`0%`).
- **License:** MIT

## How It Works

1. **Escrow Creation:** Sender generates an ephemeral Ed25519 claim keypair, derives the PDA from `["hush_link", claim_pubkey]`, and locks SOL or SPL tokens in one transaction.
2. **Client-Side Secret:** The secret stays in the URL `#fragment` and never hits the server.
3. **Two Key Modes:** Standard (`#<secret>`) or Two-Channel (`#2c.<secretA>` + `Secret B` combined via `HKDF-SHA256`).
4. **Gasless Settlement:** Recipient signs with `claim_authority` and submits to `/api/claim`.
5. **Recall & Expiry:** Unclaimed links close via `/recall` or after `expires_at`, returning funds and rent to the maker.

## TypeScript SDK Example (`src/lib/hush-links.ts`)

```ts
import { Connection, Keypair, Transaction } from "@solana/web3.js";
import { createHushLink, RPC_URL, type LinkSigner } from "./src/lib/hush-links";

const connection = new Connection(RPC_URL, "confirmed");
const keypair = Keypair.generate();

const signer: LinkSigner = {
  publicKey: keypair.publicKey,
  signTransaction: async <T extends Transaction>(tx: T): Promise<T> => {
    tx.partialSign(keypair);
    return tx;
  },
};

const created = await createHushLink({
  connection,
  signer,
  asset: "SOL",
  amount: "0.05",
  ttlSeconds: 7 * 86400,
  mode: "two_channel",
  baseUrl: "[https://hushsend.site](https://hushsend.site)",
});

console.log("Claim URL:", created.claimUrl);
console.log("Secret B:", created.secretB);
```

## Repository Layout

- `contracts/programs/hush_links`: Anchor program for SOL and SPL link creation, Ed25519 claim verification, fee splits, expiry, and cancellation.
- `contracts/tests/hush_links.ts`: Anchor integration tests.
- `src/lib/hush-links.ts`: TypeScript SDK for secret generation, `HKDF-SHA256` two-channel derivation, PDA derivation, instruction builders, and `createHushLink()`.
- `src/app/api/claim/route.ts`: Fee-payer relayer with discriminator checks, `ComputeBudget` caps, SPL mint allowlisting, rate limits, and simulation.
- `src/app/`: Next.js app for creating links (`/`), claiming (`/c/[id]`), and recalling (`/recall`).
- `examples/`: Runnable integration examples (`ai-agent/`, `tournament-prizes/`).

## Build & Run

```bash
cd contracts && npm install && anchor build && anchor test --provider.cluster localnet --skip-build
cd ~/apps/veil && npm install && npm run build && npm run start
```
