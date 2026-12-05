import assert from "node:assert/strict";
import fs from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  HushRelayerError,
  RPC_URL,
  USDC_MINT,
  calculateProtocolFee,
  createHushClient,
  fetchHushLink,
  formatAssetAmount,
  parseAssetAmount,
  type LinkSigner,
} from "../src/lib/hush-links";

function loadKeypair(filePath: string): Keypair {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function toSigner(kp: Keypair): LinkSigner {
  return {
    publicKey: kp.publicKey,
    async signTransaction(tx) {
      tx.partialSign(kp);
      return tx;
    },
  };
}

function redactClaimUrl(claimUrl: string): string {
  const hashIndex = claimUrl.indexOf("#");
  return hashIndex >= 0 ? `${claimUrl.slice(0, hashIndex)}#[redacted]` : claimUrl;
}

async function main() {
  const keypairPath =
    process.env.MAKER_KEYPAIR_PATH ||
    `${process.env.HOME}/.config/solana/devnet-deployer.json`;
  const rpcUrl = process.env.SOLANA_RPC_URL || RPC_URL;
  const baseUrl = process.env.HUSHSEND_BASE_URL || "https://hushsend.site";
  const relayerUrl = process.env.HUSHSEND_RELAYER_URL || `${baseUrl.replace(/\/+$/, "")}/api/claim`;

  const maker = loadKeypair(keypairPath);
  const client = createHushClient({
    rpcUrl,
    signer: toSigner(maker),
    relayerUrl,
    baseUrl,
  });

  // Fresh recipient wallet with 0 SOL and no pre-existing USDC token account
  const recipient = Keypair.generate();
  const amountStr = "1.00";
  const rawAmount = parseAssetAmount(amountStr, "USDC");
  const requiredRawAmount = rawAmount * 2n;
  const { fee, net } = calculateProtocolFee(rawAmount, "USDC");

  // Preflight: verify maker USDC ATA exists and has enough balance for both escrows
  const makerAta = getAssociatedTokenAddressSync(USDC_MINT, maker.publicKey);
  const makerAtaInfo = await client.connection.getAccountInfo(makerAta, "confirmed");
  if (!makerAtaInfo) {
    throw new Error(
      `Maker USDC ATA (${makerAta.toBase58()}) does not exist for mint ${USDC_MINT.toBase58()}. ` +
        `Create it with: spl-token create-account ${USDC_MINT.toBase58()} --owner ${keypairPath} --url devnet`
    );
  }
  const makerBalance = await client.connection.getTokenAccountBalance(makerAta, "confirmed");
  if (BigInt(makerBalance.value.amount) < requiredRawAmount) {
    throw new Error(
      `Maker USDC ATA (${makerAta.toBase58()}) has ${makerBalance.value.uiAmountString ?? "0"} USDC, ` +
        `need at least ${formatAssetAmount(requiredRawAmount, "USDC")} USDC to run both links`
    );
  }

  // 1. Maker funds a 1.00 USDC non-custodial escrow PDA
  const created = await client.create({
    asset: "USDC",
    amount: amountStr,
    ttlSeconds: 3600,
    mode: "two_channel",
  });
  console.log("Created USDC link:", redactClaimUrl(created.claimUrl));
  console.log("Create tx:", created.signature);

  const linkPda = new PublicKey(created.linkPda);
  const fundedEscrow = await fetchHushLink(client.connection, linkPda);
  assert.ok(fundedEscrow, "Expected escrow PDA to exist after creation");
  assert.equal(fundedEscrow.amount, rawAmount, "Escrow amount mismatch");
  console.log("Verified on-chain escrow:", formatAssetAmount(fundedEscrow.amount, "USDC"), "USDC");

  // 2. Gasless claim to the independent 0-SOL recipient wallet
  let claimSignature: string;
  try {
    const claimed = await client.claim({
      claimUrl: created.claimUrl,
      recipient: recipient.publicKey,
      secretB: created.secretB,
    });
    claimSignature = claimed.signature;
  } catch (err) {
    if (err instanceof HushRelayerError) {
      throw new Error(`Relayer failed [${err.code}] (status=${err.status ?? "n/a"}): ${err.message}`);
    }
    throw err;
  }

  console.log("Recipient wallet (0 SOL):", recipient.publicKey.toBase58());
  console.log("Gasless claim tx:", claimSignature);

  // 3. Verify recipient USDC ATA received exact net payout and escrow PDA closed
  const recipientAta = getAssociatedTokenAddressSync(USDC_MINT, recipient.publicKey);
  const tokenBalance = await client.connection.getTokenAccountBalance(recipientAta, "confirmed");
  assert.equal(
    BigInt(tokenBalance.value.amount),
    net,
    `Expected recipient ATA balance ${net.toString()} (gross ${rawAmount.toString()} - fee ${fee.toString()})`
  );
  console.log("Verified recipient settled USDC:", tokenBalance.value.uiAmountString);

  const postClaimEscrow = await fetchHushLink(client.connection, linkPda);
  assert.equal(postClaimEscrow, null, "Expected escrow PDA to be closed after claim");
  console.log("Verified escrow PDA closed:", created.linkPda);

  // 4. Maker creates a second link and recalls it directly (0% fee)
  const second = await client.create({
    asset: "USDC",
    amount: amountStr,
    ttlSeconds: 3600,
  });
  const recalled = await client.recall({
    claimUrl: second.claimUrl,
  });
  const postRecallEscrow = await fetchHushLink(client.connection, new PublicKey(second.linkPda));
  assert.equal(postRecallEscrow, null, "Expected recalled escrow PDA to be closed");
  console.log("Verified maker recall tx:", recalled.signature);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
