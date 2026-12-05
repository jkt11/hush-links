import fs from "fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import {
  RPC_URL,
  claimHushLink,
  createHushLink,
  fetchHushLink,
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

  // 1. Create a 1 USDC escrow link and claim it gaslessly via the relayer
  const created = await createHushLink({
    connection,
    signer,
    asset: "USDC",
    amount: "1.00",
    ttlSeconds: 3600,
  });
  console.log("Created USDC link:", created.claimUrl);

  const onChain = await fetchHushLink(connection, new PublicKey(created.linkPda));
  console.log("On-chain escrow status:", onChain ? `${onChain.amount} raw units locked` : "closed");

  const claimed = await claimHushLink({
    connection,
    claimUrl: created.claimUrl,
    recipient: maker.publicKey,
  });
  console.log("Gasless claim tx:", claimed.signature);

  // 2. Create a second 1 USDC link and recall it directly as maker (0% fee)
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
