# HushSend (`hush_links`)

Zero-wallet-needed Pay-by-Link escrow protocol and gasless claim interface on Solana.

- Live Devnet Preview: https://hushsend.site
- Solana Devnet Program ID: `TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak`
- License: MIT

## Architecture

- `contracts/programs/hush_links`: Anchor escrow program for SOL and SPL token links, ephemeral `#fragment` claim keypairs, optional salted 4-digit PINs, auto-expiry, and sender recall.
- `src/lib/hush-links.ts`: Client and SDK helpers for link secret generation, salted PIN hashing, PDA derivation, and instruction builders.
- `src/app/api/claim/route.ts`: Gasless fee-payer relayer endpoint sponsoring network fees so recipients require `0 SOL`.
- `src/app/`: Next.js sender, recipient claim (`/c/[id]`), and sender recall (`/recall`) web interface.

## Build

```bash
cd contracts && anchor build
npm install && npm run build
```
