import assert from "node:assert/strict";
import { createPrivateKey, sign as ed25519Sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import {
  createHushClient,
  formatAssetAmount,
  USDC_MINT,
  type V1CapableLinkSigner,
} from "../../src/lib/hush-links";

const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
);

function loadMakerKeypair(): Keypair {
  if (process.env.MAKER_SECRET_KEY) {
    const trimmed = process.env.MAKER_SECRET_KEY.trim();
    if (trimmed.startsWith("[")) {
      return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(trimmed) as number[]));
    }
    return Keypair.fromSecretKey(bs58.decode(trimmed));
  }
  const keypairPath =
    process.env.MAKER_KEYPAIR_PATH ||
    path.join(os.homedir(), ".config/solana/devnet-deployer.json");
  const raw = JSON.parse(fs.readFileSync(keypairPath, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function buildEd25519PrivateKey(keypair: Keypair) {
  // PKCS#8 DER prefix for a 32-byte Ed25519 seed
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const seed = Buffer.from(keypair.secretKey.subarray(0, 32));
  return createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, seed]),
    format: "der",
    type: "pkcs8",
  });
}

function deriveAta(owner: PublicKey, mint: PublicKey): PublicKey {
  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return ata;
}

async function getTokenBalanceRaw(connection: Connection, ata: PublicKey): Promise<bigint> {
  const info = await connection.getAccountInfo(ata, "confirmed");
  if (!info || info.data.length < 72) return BigInt(0);
  const view = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
  return view.getBigUint64(64, true);
}

async function main() {
  const maker = loadMakerKeypair();
  const privateKey = buildEd25519PrivateKey(maker);

  const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
  const baseUrl = (process.env.HUSHSEND_BASE_URL || "https://hushsend.site").replace(/\/+$/, "");
  const relayerUrl = process.env.HUSHSEND_RELAYER_URL || `${baseUrl}/api/claim`;
  const connection = new Connection(rpcUrl, "confirmed");

  const makerUsdcAta = deriveAta(maker.publicKey, USDC_MINT);
  const makerUsdcBefore = await getTokenBalanceRaw(connection, makerUsdcAta);
  console.log("Maker:", maker.publicKey.toBase58());
  console.log("Maker Devnet USDC before:", formatAssetAmount(makerUsdcBefore, "USDC"), "USDC");
  assert.ok(
    makerUsdcBefore >= BigInt(3_000_000),
    `Need at least 3.00 Devnet USDC in ${makerUsdcAta.toBase58()} (found ${formatAssetAmount(makerUsdcBefore, "USDC")})`
  );

  const signer: V1CapableLinkSigner = {
    publicKey: maker.publicKey,
    async signTransaction(tx) {
      tx.sign(maker);
      return tx;
    },
    async signV1Message(messageBytes: Uint8Array): Promise<Uint8Array> {
      assert.equal(messageBytes[0], 0x81, "Expected v1 message prefix 0x81");
      return new Uint8Array(ed25519Sign(null, Buffer.from(messageBytes), privateKey));
    },
  };

  const client = createHushClient({
    connection,
    signer,
    baseUrl,
    relayerUrl,
    relayerTimeoutMs: 25_000,
  });

  // 1. Create a 3-recipient USDC batch in a SINGLE Solana v1 (0x81) transaction
  const batchId = `devnet-v1-verify-${Date.now()}`;
  const amounts = ["1.00", "1.00", "1.00"]; // 1_000_000 micro-USDC each = 3.00 USDC total
  console.log("\n[1/4] Creating 3-item USDC batch via transactionVersion: 'v1'...");

  const batch = await client.createBatch({
    batchId,
    defaultAsset: "USDC",
    defaultMint: USDC_MINT,
    defaultTtlSeconds: 3600,
    transactionVersion: "v1",
    v1Config: {
      computeUnitLimit: 600_000,
      loadedAccountsDataSizeLimit: 32 * 1024 * 1024,
      priorityFeeLamports: BigInt(1_000),
    },
    items: amounts.map((amount) => ({ amount })),
  });

  assert.equal(batch.failedChunks.length, 0, `Batch had failed chunks: ${JSON.stringify(batch.failedChunks)}`);
  assert.equal(batch.signatures.length, 1, "All 3 USDC create instructions should pack into 1 v1 transaction");
  const v1Sig = batch.signatures[0];
  console.log("  v1 batch tx signature:", v1Sig);

  // 2. Fetch back from Devnet RPC using maxSupportedTransactionVersion: 1
  console.log("\n[2/4] Verifying v1 transaction on Devnet RPC (maxSupportedTransactionVersion: 1)...");
  const rpcRes = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getTransaction",
      params: [
        v1Sig,
        {
          encoding: "json",
          commitment: "confirmed",
          maxSupportedTransactionVersion: 1,
        },
      ],
    }),
  });
  const rpcJson = (await rpcRes.json()) as {
    error?: unknown;
    result?: { version?: number | string; meta?: { err: unknown } } | null;
  };
  assert.ok(!rpcJson.error, `RPC getTransaction error: ${JSON.stringify(rpcJson.error)}`);
  assert.ok(rpcJson.result, "Expected non-null getTransaction result");
  assert.equal(rpcJson.result.version, 1, `Expected tx version 1, got ${rpcJson.result.version}`);
  assert.equal(rpcJson.result.meta?.err, null, "Expected v1 tx meta.err === null");
  console.log("  Confirmed on-chain transaction version:", rpcJson.result.version);

  // 3. Claim items #0 and #1 independently into fresh 0-SOL wallets via gasless relayer
  console.log("\n[3/4] Claiming 2 of 3 links gaslessly into fresh 0-SOL recipient wallets...");
  const recipient0 = Keypair.generate();
  const recipient1 = Keypair.generate();

  const claim0 = await client.claim({
    claimUrl: batch.items[0].claimUrl,
    recipient: recipient0.publicKey,
  });
  const claim1 = await client.claim({
    claimUrl: batch.items[1].claimUrl,
    recipient: recipient1.publicKey,
  });
  console.log("  Item #0 claimed tx:", claim0.signature);
  console.log("  Item #1 claimed tx:", claim1.signature);

  const bal0 = await getTokenBalanceRaw(connection, deriveAta(recipient0.publicKey, USDC_MINT));
  const bal1 = await getTokenBalanceRaw(connection, deriveAta(recipient1.publicKey, USDC_MINT));
  // 0.25 USDC = 250,000; 0.30% fee = 750 (below $0.05 = 50,000 floor, so net = 200,000 = 0.20 USDC)
  assert.equal(bal0, BigInt(950_000), `Expected 950,000 micro-USDC for recipient 0, got ${bal0}`);
  assert.equal(bal1, BigInt(950_000), `Expected 950,000 micro-USDC for recipient 1, got ${bal1}`);
  console.log("  Recipient #0 net USDC:", formatAssetAmount(bal0, "USDC"), "USDC (0 SOL wallet)");
  console.log("  Recipient #1 net USDC:", formatAssetAmount(bal1, "USDC"), "USDC (0 SOL wallet)");

  // 4. Recall item #2 (unclaimed) using recallBatch (also packed as v1)
  console.log("\n[4/4] Recalling remaining unclaimed item #2 via recallBatch...");
  const recalled = await client.recallBatch({
    batchId,
    count: 3,
    transactionVersion: "v1",
    v1Config: {
      computeUnitLimit: 300_000,
      loadedAccountsDataSizeLimit: 32 * 1024 * 1024,
      priorityFeeLamports: BigInt(1_000),
    },
  });
  assert.equal(recalled.failedChunks.length, 0);
  assert.equal(recalled.items[0].recalled, false, "Item #0 was already claimed");
  assert.equal(recalled.items[1].recalled, false, "Item #1 was already claimed");
  assert.equal(recalled.items[2].recalled, true, "Item #2 should be recalled");
  console.log("  Recall v1 tx signature:", recalled.signatures[0]);

  // Verify all 3 escrow PDAs are closed and maker recovered the 0.25 USDC from item #2
  const pdaInfos = await connection.getMultipleAccountsInfo(
    batch.items.map((i) => new PublicKey(i.linkPda)),
    "confirmed"
  );
  for (let i = 0; i < pdaInfos.length; i++) {
    assert.equal(pdaInfos[i], null, `Expected escrow PDA #${i} to be closed`);
  }

  const makerUsdcAfter = await getTokenBalanceRaw(connection, makerUsdcAta);
  const netMakerSpent = makerUsdcBefore - makerUsdcAfter;
  // 2.00 USDC claimed minus 0.10 USDC protocol fees if maker ATA is also treasury ATA
  assert.ok(
    netMakerSpent === BigInt(2_000_000) || netMakerSpent === BigInt(1_900_000),
    `Expected maker net USDC outflow of 2,000,000 (or 1,900,000 when maker is fee treasury), got ${netMakerSpent}`
  );
  console.log("  All 3 escrow PDAs closed: true");
  console.log("  Maker Devnet USDC after:", formatAssetAmount(makerUsdcAfter, "USDC"), "USDC (net spent:", formatAssetAmount(netMakerSpent, "USDC"), "USDC)");
  console.log("\nSUCCESS: End-to-end Devnet Transaction v1 USDC batch lifecycle verified.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
