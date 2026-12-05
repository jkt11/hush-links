import fs from "fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  RPC_URL,
  USDC_MINT,
  claimHushLink,
  createHushLink,
  fetchHushLink,
  formatAssetAmount,
  recallHushLink,
} from "../src/lib/hush-links";

function loadKeypair(path: string): Keypair {
  const raw = JSON.parse(fs.readFileSync(path, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function toSigner(kp: Keypair) {
  return {
    publicKey: kp.publicKey,
    async signTransaction<T extends { partialSign: (...signers: Keypair[]) => void }>(tx: T) {
      tx.partialSign(kp);
      return tx;
    },
  };
}

async function main() {
  const keypairPath = process.env.MAKER_KEYPAIR_PATH || "./devnet-wallet.json";
  const maker = loadKeypair(keypairPath);
  const connection = new Connection(RPC_URL, "confirmed");
  const signer = toSigner(maker);

  // Fresh recipient wallet with 0 SOL and no pre-existing USDC token account
  const recipient = Keypair.generate();

  // 1. Maker locks 1.00 USDC into a non-custodial escrow PDA
  const created = await createHushLink({
    connection,
    signer,
    asset: "USDC",
    amount: "1.00",
    ttlSeconds: 3600,
  });
  console.log("Created USDC link:", created.claimUrl);

  const onChain = await fetchHushLink(connection, new PublicKey(created.linkPda));
  console.log(
    "On-chain escrow status:",
    onChain ? `${formatAssetAmount(onChain.amount, "USDC")} USDC locked` : "closed"
  );

  // 2. Gasless claim to the independent 0-SOL recipient wallet
  const claimed = await claimHushLink({
    connection,
    claimUrl: created.claimUrl,
    recipient: recipient.publicKey,
  });
  console.log("Recipient wallet (0 SOL):", recipient.publicKey.toBase58());
  console.log("Gasless claim tx:", claimed.signature);

  const recipientAta = getAssociatedTokenAddressSync(USDC_MINT, recipient.publicKey);
  const tokenBalance = await connection.getTokenAccountBalance(recipientAta, "confirmed");
  console.log("Recipient settled USDC balance:", tokenBalance.value.uiAmountString);

  // 3. Maker creates a second link and recalls it directly (0% fee)
  const second = await createHushLink({
    connection,
    signer,
    asset: "USDC",
    amount: "1.00",
    ttlSeconds: 3600,
  });
  const recalled = await recallHushLink({
    connection,
    claimUrl: second.claimUrl,
    signer,
  });
  console.log("Maker recall tx:", recalled.signature);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
