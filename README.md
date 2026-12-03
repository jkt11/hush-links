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

## TypeScript SDK Examples (`src/lib/hush-links.ts`)

### Create a Two-Channel Link

    import { Connection, Transaction } from "@solana/web3.js";
    import {
      generateTwoChannelSecrets,
      deriveTwoChannelKeypair,
      encodeTwoChannelFragment,
      buildCreateSolLinkIx,
      parseAssetAmount,
    } from "./src/lib/hush-links";

    const connection = new Connection("https://api.devnet.solana.com", "confirmed");
    const { secretA, secretB } = generateTwoChannelSecrets();
    const derived = await deriveTwoChannelKeypair(secretA, secretB);
    if (!derived) throw new Error("Failed to derive claim keypair");

    const ix = buildCreateSolLinkIx({
      maker: senderPublicKey,
      claimPubkey: derived.claimKeypair.publicKey,
      amount: parseAssetAmount("0.1", "SOL"),
      expiresAt: Math.floor(Date.now() / 1000) + 7 * 86400,
      pinHash: null,
    });

    // Sign & send `tx.add(ix)` with sender wallet, then share separately:
    const shareUrl = `https://hushsend.site/c/${derived.linkPda.toBase58()}#${encodeTwoChannelFragment(secretA)}`;
    // Send `secretB` over a second channel

### Claim Gaslessly via `/api/claim`

    import { Connection, PublicKey, Transaction } from "@solana/web3.js";
    import {
      deriveTwoChannelKeypair,
      fetchHushLink,
      buildClaimSolLinkIx,
    } from "./src/lib/hush-links";

    const connection = new Connection("https://api.devnet.solana.com", "confirmed");
    const derived = await deriveTwoChannelKeypair(secretA, secretB);
    if (!derived) throw new Error("Invalid secrets");

    const link = await fetchHushLink(connection, derived.linkPda);
    if (!link) throw new Error("Link already claimed or expired");

    const { feePayer } = await fetch("https://hushsend.site/api/claim").then((r) => r.json());
    const relayerPubkey = new PublicKey(feePayer);

    const claimIx = buildClaimSolLinkIx({
      feePayer: relayerPubkey,
      claimAuthority: derived.claimKeypair.publicKey,
      maker: link.maker,
      recipient: recipientPublicKey,
      pin: null,
    });

    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    const tx = new Transaction({ feePayer: relayerPubkey, blockhash, lastValidBlockHeight }).add(claimIx);
    tx.partialSign(derived.claimKeypair);

    const { signature } = await fetch("https://hushsend.site/api/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ transaction: tx.serialize({ requireAllSignatures: false }).toString("base64") }),
    }).then((r) => r.json());
