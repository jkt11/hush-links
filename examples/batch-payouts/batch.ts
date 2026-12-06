import { Connection, Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { createHushClient, formatAssetAmount } from "../../src/lib/hush-links";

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

  const batchId = process.env.BATCH_ID || "demo-bounty-batch-001";

  console.log("Creating batch:", batchId, "from maker:", maker.publicKey.toBase58());
  const created = await client.createBatch({
    batchId,
    defaultAsset: "SOL",
    defaultTtlSeconds: 24 * 3600,
    items: [
      { amount: "0.01" },
      { amount: "0.02" },
      { amount: "0.015" },
    ],
    onProgress({ completedChunks, totalChunks, completedItems, totalItems }) {
      console.log(
        `Progress: chunks ${completedChunks}/${totalChunks}, items ${completedItems}/${totalItems}`
      );
    },
  });

  console.log("Signatures:", created.signatures);
  for (const item of created.items) {
    console.log(
      `#${item.index} [${item.alreadyExisted ? "EXISTED" : "NEW"}] ${item.linkPda} -> ${item.claimUrl}`
    );
  }

  if (process.env.RECALL_AFTER === "1") {
    console.log("Recalling batch:", batchId);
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
