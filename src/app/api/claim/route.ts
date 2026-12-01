import fs from "fs";
import { NextRequest, NextResponse } from "next/server";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
} from "@solana/web3.js";
import idl from "@/idl/hush_links.json";
import { checkRateLimit } from "@/lib/solana";

const RPC_URL =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey(
  process.env.NEXT_PUBLIC_HUSH_PROGRAM_ID ||
    "TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak"
);
const KEYPAIR_PATH =
  process.env.RELAYER_KEYPAIR_PATH ||
  "/home/jkt/.config/solana/devnet-deployer.json";

let cachedRelayer: Keypair | null = null;

function getRelayerKeypair(): Keypair {
  if (cachedRelayer) return cachedRelayer;
  const raw = JSON.parse(fs.readFileSync(KEYPAIR_PATH, "utf8")) as number[];
  cachedRelayer = Keypair.fromSecretKey(Uint8Array.from(raw));
  return cachedRelayer;
}

function getAllowedClaimDiscriminators(): Buffer[] {
  const allowed = ["claim_sol_link", "claim_spl_link"];
  return (
    idl as { instructions: Array<{ name: string; discriminator: number[] }> }
  ).instructions
    .filter((ix) => allowed.includes(ix.name))
    .map((ix) => Buffer.from(ix.discriminator));
}

export async function GET() {
  try {
    const relayer = getRelayerKeypair();
    return NextResponse.json({
      feePayer: relayer.publicKey.toBase58(),
      programId: PROGRAM_ID.toBase58(),
      cluster: process.env.NEXT_PUBLIC_SOLANA_CLUSTER || "devnet",
    });
  } catch (err) {
    console.error("Relayer keypair load error:", err);
    return NextResponse.json(
      { error: "Relayer unavailable" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const ip = req.headers.get("x-real-ip") || "anon";
  if (!checkRateLimit(`claim:${ip}`, 10, 60_000)) {
    return NextResponse.json(
      { error: "Too many claim attempts. Please wait a moment." },
      { status: 429 }
    );
  }

  try {
    const body = await req.json();
    const txBase64 = body?.transaction;
    if (!txBase64 || typeof txBase64 !== "string") {
      return NextResponse.json(
        { error: "Missing serialized transaction" },
        { status: 400 }
      );
    }

    const relayer = getRelayerKeypair();
    const txBuffer = Buffer.from(txBase64, "base64");
    const tx = Transaction.from(txBuffer);

    if (!tx.feePayer || !tx.feePayer.equals(relayer.publicKey)) {
      return NextResponse.json(
        { error: "Invalid feePayer on transaction" },
        { status: 400 }
      );
    }

    const allowedDiscriminators = getAllowedClaimDiscriminators();
    let hasClaimInstruction = false;

    for (const ix of tx.instructions) {
      if (ix.programId.equals(ComputeBudgetProgram.programId)) {
        continue;
      }
      if (!ix.programId.equals(PROGRAM_ID)) {
        return NextResponse.json(
          { error: "Unauthorized program instruction in claim transaction" },
          { status: 400 }
        );
      }
      const disc = ix.data.subarray(0, 8);
      const isAllowedClaim = allowedDiscriminators.some((allowed) =>
        allowed.equals(disc)
      );
      if (!isAllowedClaim) {
        return NextResponse.json(
          { error: "Only claim instructions may be sponsored by relayer" },
          { status: 400 }
        );
      }
      hasClaimInstruction = true;
    }

    if (!hasClaimInstruction) {
      return NextResponse.json(
        { error: "Missing Hush Link claim instruction" },
        { status: 400 }
      );
    }

    // Attach relayer feePayer signature alongside client's claimAuthority signature
    tx.partialSign(relayer);

    if (!tx.verifySignatures()) {
      return NextResponse.json(
        { error: "Invalid claim secret signature" },
        { status: 400 }
      );
    }

    const connection = new Connection(RPC_URL, "confirmed");

    // Simulate before broadcasting so failed PINs or expired links never burn relayer gas
    const sim = await connection.simulateTransaction(tx);
    if (sim.value.err) {
      const logs = sim.value.logs?.join(" | ") || "";
      if (logs.includes("InvalidPin")) {
        return NextResponse.json(
          { error: "Incorrect 4-digit release PIN." },
          { status: 400 }
        );
      }
      if (logs.includes("LinkExpired")) {
        return NextResponse.json(
          { error: "This Hush Link has expired." },
          { status: 400 }
        );
      }
      return NextResponse.json(
        { error: "Claim simulation failed", details: logs.slice(-240) },
        { status: 400 }
      );
    }

    const rawTx = tx.serialize();
    const signature = await connection.sendRawTransaction(rawTx, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });

    await connection.confirmTransaction(signature, "confirmed");

    return NextResponse.json({
      signature,
      explorerUrl: `https://explorer.solana.com/tx/${signature}?cluster=devnet`,
    });
  } catch (err: unknown) {
    const message =
      err instanceof Error ? err.message : "Failed to broadcast claim";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
