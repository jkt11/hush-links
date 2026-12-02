# HushSend (`hush_links`)

Zero-wallet-needed Pay-by-Link escrow protocol, gasless claim relayer, and TypeScript SDK on Solana.

- -*Liv Devnet Preview:** https://hushsend.site
- -*Solana Devnet Program ID:** `TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak`
- -*Protocol Fee:** `0.30%` on claim (`0.00005 SOL` or `$0.05 USDC` minimum floor) - link creation and sender recall have `0%` protocol fee.
- -*License:** MIT

## Architecture

- `contracts/programs/hush_links`: Anchor escrow program for SOL and SPL token links, ephemeral `#fragment` claim authorities, optional salted 4-digit PINs, auto-expiry, and sender recall.
- `contracts/tests/hush_links.ts`: Integration test suite verifying gasless `0 SOL` claims, salted SHA-256 PIN checks, SPL ATA creation/close rent recovery, and expiry refunds.
- `src/lib/hush-links.ts`: Client & SDK helpers for ephemeral link secret generation, salted PIN hashing, PDA derivation, and instruction builders.
- `src/app/api/claim/route.ts`: Hardened gasless fee-payer relayer endpoint (ComputeBudget caps, per-IP and per-link rate limiting, SPL mint allowlisting, and pre-broadcast simulation).
- `src/app/`: Next.js sender, recipient claim (`/c/[id]`) with Instant Browser Wallet, and sender recall (`/recall`) web interface.

## Security Model

1. **Non-Custodial `#fragment` Secrets:** The 32-byte claim secret lives exclusively in the URL `#fragment` (`https://hushsend.site/c/<PDA>#<secret>`), which browsers never send in HTTP requests to the server.
2. **Salted Release PINs:** Optional 4-digit PINs are hashed client-side as `SHA-256(claimPubkey || pin)` before on-chain storage, preventing rainbow-table lookups across links.
3. **Relayer Hardening:** `/api/claim` verifies instruction discriminators, caps `ComputeBudget` priority fees, rate-limits per-link PIN attempts, allowlists supported SPL mints, and simulates transactions prior to broadcast.

## TypeScript SDK Quickstart (`src/lib/hush-links.ts`)

```ts
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import {
  generateLinkSecret,
  computeSaltedPinHash,
  buildCreateSolLinkIx,
  parseAssetAmount,
} from "./src/lib/hush-links";

const connection = new Connection("https://api.devnet.solana.com", "confirmed");
const { secretBase58, claimKeypair, linkPda } = generateLinkSecret();

const pinHash = await computeSaltedPinHash(claimKeypair.publicKey, "4829");
const expiresAt = Math.floor(Date.now() / 1000) + 7 * 86400; // 7 days

const ix = buildCreateSolLinkIx({
  maker: senderPublicKey,
  claimPubkey: claimKeypair.publicKey,
  amount: parseAssetAmount("0.1", "SOL"),
  expiresAt,
  pinHash,
});

// Sign & send `tx.add(ix)` with sender wallet, then share:
const shareUrl = `[https://hushsend.site/c/](https://hushsend.site/c/)${linkPda.toBase58()}#${secretBase58}`;
```

### Gasless Claim Example (`POST /api/claim`)

```ts
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import {
  keypairFromFragmentSecret,
  fetchHushLink,
  buildClaimSolLinkIx,
} from "./src/lib/hush-links";

const connection = new Connection("[https://api.devnet.solana.com](https://api.devnet.solana.com)", "confirmed");
const claimKeypair = keypairFromFragmentSecret(secretBase58)!;
const link = (await fetchHushLink(connection, linkPda))!;

// 1. Fetch the gasless relayer feePayer
const { feePayer } = await fetch("[https://hushsend.site/api/claim](https://hushsend.site/api/claim)").then((r) => r.json());
const relayerPubkey = new PublicKey(feePayer);

// 2. Build & partial-sign with the ephemeral claim authority
const claimIx = buildClaimSolLinkIx({
  feePayer: relayerPubkey,
  claimAuthority: claimKeypair.publicKey,
  maker: link.maker,
  recipient: recipientPublicKey,
  pin: "4829", // or null if no PIN was set
});

const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
const claimTx = new Transaction({
  feePayer: relayerPubkey,
  blockhash,
  lastValidBlockHeight,
}).add(claimIx);

claimTx.partialSign(claimKeypair);

// 3. Submit to HushSend relayer (0 SOL required in recipient wallet)
const { signature } = await fetch("[https://hushsend.site/api/claim](https://hushsend.site/api/claim)", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    transaction: claimTx.serialize({ requireAllSignatures: false }).toString("base64"),
  }),
}).then((r) => r.json());
```

## Build & Test

```bash
# 1. Anchor program & integration tests
cd contracts && npm install && anchor build && anchor test --provider.cluster localnet --skip-build

# 2. Next.js frontend & gasless relayer
cd .. && npm install && npm run build && npm run start
```
