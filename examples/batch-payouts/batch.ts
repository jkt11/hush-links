import { Connection, Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import {
  createHushClient,
  formatAssetAmount,
  USDC_MINT,
} from "../../src/lib/hush-links";

function loadMakerKeypair(): Keypair {
  const secret = process.env.MAKER_SECRET_KEY;
  if (!secret) {
    throw new Error("Set MAKER_SECRET_KEY (base58 or JSON byte array) in env");
  }
  const trimmed = secret.trim();
  if (trimmed.startsWith("[")) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(trimmed) as number[]));
  }
  return Keypair.fromSecretKey(bs58.decode(trimmed));
}

function redactClaimUrl(claimUrl: string): string {
  const hashIdx = claimUrl.indexOf("#");
  return hashIdx >= 0 ? `${claimUrl.slice(0, hashIdx)}#<redacted>` : claimUrl;
}

async function deliverClaimUrlPrivately(
  recipientHandle: string,
  claimUrl: string
): Promise<void> {
  // Replace with your encrypted DM, email, or webhook dispatch.
  // Never log full claimUrl values containing #fragment secrets to stdout/APM.
  void claimUrl;
  console.log(`Dispatched private claim link to ${recipientHandle}`);
}

async function main() {
  const maker = loadMakerKeypair();
  const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
  const connection = new Connection(rpcUrl, "confirmed");

  const client = createHushClient({
    connection,
    baseUrl: process.env.HUSH_BASE_URL || "https://hushsend.site",
    signer: {
      publicKey: maker.publicKey,
      async signTransaction(tx) {
        tx.sign(maker);
        return tx;
      },
    },
  });

  const batchId = process.env.BATCH_ID || "demo-usdc-bounty-001";
  const payouts = [
    { recipient: "@alice", amount: "1.00" },
    { recipient: "@bob", amount: "2.50" },
    { recipient: "@charlie", amount: "1.50" },
  ];

  console.log("Creating USDC batch:", batchId, "from maker:", maker.publicKey.toBase58());
  const created = await client.createBatch({
    batchId,
    defaultAsset: "USDC",
    defaultMint: USDC_MINT,
    defaultTtlSeconds: 24 * 3600,
    items: payouts.map((p) => ({ amount: p.amount })),
    onProgress({ completedChunks, totalChunks, completedItems, totalItems }) {
      console.log(
        `Progress: chunks ${completedChunks}/${totalChunks}, items ${completedItems}/${totalItems}`
      );
    },
  });

  console.log("Transaction signatures:", created.signatures);
  for (const item of created.items) {
    const recipient = payouts[item.index]?.recipient || `item-${item.index}`;
    console.log(
      `#${item.index} [${item.alreadyExisted ? "EXISTED" : "NEW"}] ${item.linkPda} -> ${redactClaimUrl(item.claimUrl)}`
    );
    await deliverClaimUrlPrivately(recipient, item.claimUrl);
  }

  if (process.env.RECALL_AFTER === "1") {
    console.log("Recalling unclaimed escrows for batch:", batchId);
    const recalled = await client.recallBatch({
      batchId,
      count: created.items.length,
    });
    for (const item of recalled.items) {
      console.log(
        `#${item.index} recalled=${item.recalled} amount=${formatAssetAmount(item.amount, item.asset)} ${item.asset} ${item.reason || ""}`
      );
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
