# @hushsend/sdk

Non-custodial Solana claim-link and gasless payout SDK for HushSend (https://hushsend.site).

## Install

```bash
npm install @hushsend/sdk @solana/web3.js @solana/spl-token
```

## Quick Start

```ts
import { PublicKey } from "@solana/web3.js";
import { createHushClient, parseAssetAmount } from "@hushsend/sdk";

const client = createHushClient({
  rpcUrl: "[https://api.devnet.solana.com](https://api.devnet.solana.com)",
  baseUrl: "[https://hushsend.site](https://hushsend.site)",
  signer: walletAdapterOrKeypairSigner,
});

// Create a 1.00 USDC escrow claim link
const created = await client.create({
  asset: "USDC",
  amount: parseAssetAmount("1.00", "USDC"),
  ttlSeconds: 3600,
});

// Claim gaslessly (0 SOL required on recipient)
const claimed = await client.claim({
  claimUrl: created.claimUrl,
  recipient: new PublicKey("..."),
});
```
