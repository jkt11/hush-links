import fs from "fs";
import path from "path";
import { Connection, Keypair, Transaction } from "@solana/web3.js";
import {
  createHushLink,
  RPC_URL,
  type AssetKind,
  type LinkSecurityMode,
  type LinkSigner,
} from "../../src/lib/hush-links";

interface PayoutEntry {
  recipient: string;
  asset: AssetKind;
  amount: string;
  mode?: LinkSecurityMode;
  ttlSeconds?: number;
}

const SAMPLE_PAYOUTS: PayoutEntry[] = [
  { recipient: "@1st_place", asset: "USDC", amount: "25", mode: "two_channel" },
  { recipient: "@2nd_place", asset: "USDC", amount: "10", mode: "standard" },
  { recipient: "@3rd_place", asset: "USDC", amount: "5", mode: "standard" },
];

function loadKeypair(filePath: string): Keypair {
  const resolved = path.resolve(filePath);
  const secret = JSON.parse(fs.readFileSync(resolved, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(secret));
}

function asLinkSigner(keypair: Keypair): LinkSigner {
  return {
    publicKey: keypair.publicKey,
    signTransaction: async <T extends Transaction>(tx: T): Promise<T> => {
      tx.partialSign(keypair);
      return tx;
    },
  };
}

async function runPayouts(payouts: PayoutEntry[]) {
  const keypairPath =
    process.env.PAYOUT_KEYPAIR_PATH ||
    path.join(process.env.HOME || "~", ".config/solana/devnet-deployer.json");
  const rpcUrl = process.env.SOLANA_RPC_URL || RPC_URL;
  const baseUrl = process.env.HUSHSEND_BASE_URL || "https://hushsend.site";

  const authority = loadKeypair(keypairPath);
  const connection = new Connection(rpcUrl, "confirmed");
  const signer = asLinkSigner(authority);

  console.log(`Authority: ${authority.publicKey.toBase58()}`);
  console.log(`RPC: ${rpcUrl}`);
  console.log(`Creating ${payouts.length} payout link(s)...\n`);

  for (const entry of payouts) {
    const created = await createHushLink({
      connection,
      signer,
      asset: entry.asset,
      amount: entry.amount,
      ttlSeconds: entry.ttlSeconds ?? 7 * 86400,
      mode: entry.mode ?? "standard",
      baseUrl,
    });

    console.log(`Winner:    ${entry.recipient} (${entry.amount} ${entry.asset})`);
    console.log(`Mode:      ${created.mode}`);
    console.log(`Link PDA:  ${created.linkPda}`);
    console.log(`Claim URL: ${created.claimUrl}`);
    if (created.secretB) {
      console.log(`Secret B:  ${created.secretB}  <-- send over a second channel`);
    }
    console.log(`Tx Sig:    ${created.signature}\n`);
  }
}

runPayouts(SAMPLE_PAYOUTS).catch((err) => {
  console.error("Payout script failed:", err);
  process.exit(1);
});
