import fs from "fs";
import { NextRequest, NextResponse } from "next/server";
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import idl from "@/idl/hush_links.json";
import { DEVNET_USDC_MINT } from "@/lib/hush-links";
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

const MAX_COMPUTE_UNITS = 250_000;
const MAX_PRIORITY_MICRO_LAMPORTS = 50_000;
const RELAYER_SPL_FEE = BigInt(process.env.RELAYER_SPL_FEE || "0");
const ALLOWED_SPL_MINTS = new Set([
  DEVNET_USDC_MINT.toBase58(),
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // Mainnet USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // Mainnet USDT
]);

let cachedRelayer: Keypair | null = null;

function getRelayerKeypair(): Keypair {
  if (cachedRelayer) return cachedRelayer;
  const raw = JSON.parse(fs.readFileSync(KEYPAIR_PATH, "utf8")) as number[];
  cachedRelayer = Keypair.fromSecretKey(Uint8Array.from(raw));
  return cachedRelayer;
}

function getAllowedClaimDiscriminators(): Map<string, Buffer> {
  const allowed = ["claim_sol_link", "claim_spl_link"];
  const map = new Map<string, Buffer>();
  for (const ix of (
    idl as { instructions: Array<{ name: string; discriminator: number[] }> }
  ).instructions) {
    if (allowed.includes(ix.name)) {
      map.set(ix.name, Buffer.from(ix.discriminator));
    }
  }
  return map;
}

function getClientIp(req: NextRequest): string {
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || "anon";
}

function parseOptionStringLength(data: Buffer, offset: number): number | null {
  if (offset >= data.length) return null;
  const tag = data[offset];
  if (tag === 0) return offset + 1;
  if (tag !== 1 || offset + 5 > data.length) return null;
  const strLen = data.readUInt32LE(offset + 1);
  const nextOffset = offset + 5 + strLen;
  if (nextOffset > data.length) return null;
  return nextOffset;
}

function decodeRelayerFeeArg(data: Buffer): bigint | null {
  // Layout after 8-byte discriminator: pin: Option<String>, relayer_fee: Option<u64>
  const afterPin = parseOptionStringLength(data, 8);
  if (afterPin === null || afterPin >= data.length) return null;
  const tag = data[afterPin];
  if (tag === 0) {
    return afterPin + 1 === data.length ? BigInt(0) : null;
  }
  if (tag === 1 && afterPin + 9 === data.length) {
    return data.readBigUInt64LE(afterPin + 1);
  }
  return null;
}

export async function GET() {
  try {
    const relayer = getRelayerKeypair();
    return NextResponse.json({
      feePayer: relayer.publicKey.toBase58(),
      programId: PROGRAM_ID.toBase58(),
      cluster: process.env.NEXT_PUBLIC_SOLANA_CLUSTER || "devnet",
      relayerSplFee: RELAYER_SPL_FEE.toString(),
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
  const ip = getClientIp(req);
  if (!checkRateLimit(`claim:ip:${ip}`, 10, 60_000)) {
    return NextResponse.json(
      { error: "Too many claim attempts. Please wait a moment." },
      { status: 429 }
    );
  }

  try {
    const body = await req.json();
    const txBase64 = body?.transaction;
    if (!txBase64 || typeof txBase64 !== "string" || txBase64.length > 4096) {
      return NextResponse.json(
        { error: "Invalid serialized transaction" },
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

    const discMap = getAllowedClaimDiscriminators();
    const solDisc = discMap.get("claim_sol_link");
    const splDisc = discMap.get("claim_spl_link");
    let claimInstructionCount = 0;

    for (const ix of tx.instructions) {
      if (ix.programId.equals(ComputeBudgetProgram.programId)) {
        const cbType = ComputeBudgetInstruction.decodeInstructionType(ix);
        if (cbType === "SetComputeUnitLimit") {
          const { units } = ComputeBudgetInstruction.decodeSetComputeUnitLimit(ix);
          if (units > MAX_COMPUTE_UNITS) {
            return NextResponse.json(
              { error: "Compute unit limit exceeds relayer cap" },
              { status: 400 }
            );
          }
        } else if (cbType === "SetComputeUnitPrice") {
          const { microLamports } =
            ComputeBudgetInstruction.decodeSetComputeUnitPrice(ix);
          if (microLamports > BigInt(MAX_PRIORITY_MICRO_LAMPORTS)) {
            return NextResponse.json(
              { error: "Priority fee exceeds relayer cap" },
              { status: 400 }
            );
          }
        } else {
          return NextResponse.json(
            { error: "Unsupported ComputeBudget instruction" },
            { status: 400 }
          );
        }
        continue;
      }

      if (!ix.programId.equals(PROGRAM_ID)) {
        return NextResponse.json(
          { error: "Unauthorized program instruction in claim transaction" },
          { status: 400 }
        );
      }

      const disc = ix.data.subarray(0, 8);
      const isSolClaim = solDisc ? solDisc.equals(disc) : false;
      const isSplClaim = splDisc ? splDisc.equals(disc) : false;

      if (!isSolClaim && !isSplClaim) {
        return NextResponse.json(
          { error: "Only claim instructions may be sponsored by relayer" },
          { status: 400 }
        );
      }

      const claimAuthority = ix.keys[1]?.pubkey;
      if (!claimAuthority) {
        return NextResponse.json(
          { error: "Malformed claim instruction accounts" },
          { status: 400 }
        );
      }

      if (!checkRateLimit(`claim:link:${claimAuthority.toBase58()}`, 5, 600_000)) {
        return NextResponse.json(
          { error: "Too many attempts on this Hush Link. Try again in 10 minutes." },
          { status: 429 }
        );
      }

      if (isSplClaim) {
        const mintKey = ix.keys[5]?.pubkey;
        if (!mintKey || !ALLOWED_SPL_MINTS.has(mintKey.toBase58())) {
          return NextResponse.json(
            { error: "Unsupported SPL token mint for gasless sponsorship" },
            { status: 400 }
          );
        }

        const decodedFee = decodeRelayerFeeArg(ix.data);
        if (decodedFee === null || decodedFee !== RELAYER_SPL_FEE) {
          return NextResponse.json(
            { error: "Invalid relayer fee on SPL claim instruction" },
            { status: 400 }
          );
        }

        const relayerAtaMeta = ix.keys[10];
        if (!relayerAtaMeta) {
          return NextResponse.json(
            { error: "Missing relayer token account on SPL claim instruction" },
            { status: 400 }
          );
        }

        if (RELAYER_SPL_FEE > BigInt(0)) {
          const expectedAta = getAssociatedTokenAddressSync(
            mintKey,
            relayer.publicKey,
            true
          );
          if (!relayerAtaMeta.pubkey.equals(expectedAta)) {
            return NextResponse.json(
              { error: "Invalid relayer token account address" },
              { status: 400 }
            );
          }
        }
      }

      claimInstructionCount += 1;
    }

    if (claimInstructionCount !== 1) {
      return NextResponse.json(
        { error: "Transaction must contain exactly one Hush Link claim instruction" },
        { status: 400 }
      );
    }

    tx.partialSign(relayer);

    if (!tx.verifySignatures()) {
      return NextResponse.json(
        { error: "Invalid claim secret signature" },
        { status: 400 }
      );
    }

    const connection = new Connection(RPC_URL, "confirmed");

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
