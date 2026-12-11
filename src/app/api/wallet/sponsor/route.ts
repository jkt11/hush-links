import crypto from "crypto";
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
import {
  DISC_ADD_AUTHORITY,
  DISC_CREATE_SESSION,
  DISC_CREATE_WALLET,
  DISC_EXECUTE,
} from "@lazorkit/sdk-legacy";
import { getClusterLabel, RPC_URL } from "@/lib/hush-links";
import { resolveLazorKitV2ProgramId } from "@/lib/lazorkit-v2";
import {
  SolanaRelayerGuard,
  extractNetRelayerLamportSpend,
} from "@/lib/solana-relayer-guard";

export const runtime = "nodejs";

const CLUSTER = getClusterLabel();
const LK2_PROGRAM_ID = resolveLazorKitV2ProgramId();
const KEYPAIR_PATH =
  process.env.RELAYER_KEYPAIR_PATH ||
  "/home/jkt/.config/solana/devnet-deployer.json";
const RELAYER_DB_PATH =
  process.env.RELAYER_DB_PATH || "./.data/relayer-guard.db";

const MAX_COMPUTE_UNITS = 400_000;
const MAX_PRIORITY_MICRO_LAMPORTS = 50_000;
const ESTIMATED_WALLET_SPONSOR_LAMPORTS = BigInt(5_000_000);
const MIN_FLOAT_LAMPORTS = BigInt(
  process.env.RELAYER_MIN_FLOAT_LAMPORTS || "50000000"
);
const DAILY_SPEND_CAP_LAMPORTS = BigInt(
  process.env.RELAYER_MAX_DAILY_SPEND_LAMPORTS || "100000000"
);

const ALLOWED_DISCS = new Set<number>([
  DISC_CREATE_WALLET,
  DISC_ADD_AUTHORITY,
  DISC_EXECUTE,
  DISC_CREATE_SESSION,
]);

let cachedRelayer: Keypair | null = null;
let cachedGuard: SolanaRelayerGuard | null = null;
let cachedConnection: Connection | null = null;

function getRelayerKeypair(): Keypair {
  if (cachedRelayer) return cachedRelayer;
  const raw = JSON.parse(
    fs.readFileSync(/*turbopackIgnore: true*/ KEYPAIR_PATH, "utf8")
  ) as number[];
  cachedRelayer = Keypair.fromSecretKey(Uint8Array.from(raw));
  return cachedRelayer;
}

function getGuard(): SolanaRelayerGuard {
  if (cachedGuard) return cachedGuard;
  cachedGuard = new SolanaRelayerGuard({
    dbPath: RELAYER_DB_PATH,
    dailySpendCapLamports: DAILY_SPEND_CAP_LAMPORTS,
    minFloatLamports: MIN_FLOAT_LAMPORTS,
    reservationTtlMs: 30_000,
  });
  return cachedGuard;
}

function getConnection(): Connection {
  if (cachedConnection) return cachedConnection;
  cachedConnection = new Connection(RPC_URL, "confirmed");
  return cachedConnection;
}

function errorResponse(
  code: string,
  error: string,
  status: number,
  extra?: Record<string, unknown>
) {
  return NextResponse.json({ code, error, ...extra }, { status });
}

export async function GET() {
  try {
    const relayer = getRelayerKeypair();
    const guard = getGuard();
    const connection = getConnection();
    const bal = BigInt(await connection.getBalance(relayer.publicKey));
    return NextResponse.json({
      available: guard.isAvailable(bal),
      feePayer: relayer.publicKey.toBase58(),
      programId: LK2_PROGRAM_ID.toBase58(),
      cluster: CLUSTER,
    });
  } catch {
    return errorResponse("RELAYER_UNAVAILABLE", "Wallet relayer unavailable", 500);
  }
}

export async function POST(req: NextRequest) {
  const guard = getGuard();
  const globalLimit = guard.consumeRateLimit({
    bucketKey: "global:wallet_sponsor",
    limit: 60,
    windowMs: 60_000,
  });
  if (!globalLimit.allowed) {
    return errorResponse("RATE_LIMITED", "Wallet relayer busy. Try again shortly.", 429);
  }

  let spendReservationId: string | null = null;
  let broadcastAttempted = false;

  try {
    const body = await req.json();
    const txBase64 = body?.transaction;
    if (!txBase64 || typeof txBase64 !== "string" || txBase64.length > 8192) {
      return errorResponse("INVALID_TRANSACTION", "Invalid serialized transaction", 400);
    }

    const tx = Transaction.from(Buffer.from(txBase64, "base64"));
    const relayer = getRelayerKeypair();
    if (!tx.feePayer || !tx.feePayer.equals(relayer.publicKey)) {
      return errorResponse("INVALID_FEE_PAYER", "Invalid feePayer on wallet transaction", 400);
    }

    let lk2IxCount = 0;
    let targetResource = relayer.publicKey.toBase58();

    for (const ix of tx.instructions) {
      if (ix.programId.equals(ComputeBudgetProgram.programId)) {
        const cbType = ComputeBudgetInstruction.decodeInstructionType(ix);
        if (cbType === "SetComputeUnitLimit") {
          const { units } = ComputeBudgetInstruction.decodeSetComputeUnitLimit(ix);
          if (units <= 0 || units > MAX_COMPUTE_UNITS) {
            return errorResponse("INVALID_COMPUTE_BUDGET", "Compute budget out of bounds", 400);
          }
        } else if (cbType === "SetComputeUnitPrice") {
          const { microLamports } = ComputeBudgetInstruction.decodeSetComputeUnitPrice(ix);
          if (microLamports > BigInt(MAX_PRIORITY_MICRO_LAMPORTS)) {
            return errorResponse("INVALID_COMPUTE_BUDGET", "Priority fee exceeds cap", 400);
          }
        } else {
          return errorResponse("INVALID_COMPUTE_BUDGET", "Unsupported compute budget instruction", 400);
        }
        continue;
      }

      if (!ix.programId.equals(LK2_PROGRAM_ID)) {
        return errorResponse("UNAUTHORIZED_PROGRAM", "Only LazorKit V2 instructions are allowed", 400);
      }

      const disc = ix.data.length > 0 ? ix.data[0] : -1;
      if (!ALLOWED_DISCS.has(disc)) {
        return errorResponse("UNSUPPORTED_INSTRUCTION", "Unsupported LazorKit V2 instruction", 400);
      }

      const accountOrWallet: PublicKey | undefined =
        disc === DISC_CREATE_WALLET ? ix.keys[1]?.pubkey : ix.keys[0]?.pubkey;
      if (accountOrWallet) {
        targetResource = accountOrWallet.toBase58();
      }
      lk2IxCount += 1;
    }

    if (lk2IxCount === 0) {
      return errorResponse("INVALID_INSTRUCTION_COUNT", "No LazorKit V2 instruction found", 400);
    }

    tx.partialSign(relayer);
    if (!tx.verifySignatures()) {
      return errorResponse("INVALID_SIGNATURE", "Transaction signature verification failed", 400);
    }

    const connection = getConnection();
    const currentBalance = BigInt(await connection.getBalance(relayer.publicKey));
    const candidateId = crypto.randomUUID();
    const spendCheck = guard.reserveSpendBudget({
      reservationId: candidateId,
      resourceId: `lk2:${targetResource}`,
      estimatedLamports: ESTIMATED_WALLET_SPONSOR_LAMPORTS,
      currentBalanceLamports: currentBalance,
    });
    if (!spendCheck.allowed) {
      return errorResponse(
        "RELAYER_BUDGET_EXHAUSTED",
        spendCheck.reason || "Sponsorship budget unavailable",
        503
      );
    }
    spendReservationId = candidateId;

    const sim = await connection.simulateTransaction(tx);
    if (sim.value.err) {
      guard.releaseSpendReservation(spendReservationId);
      spendReservationId = null;
      const logs = sim.value.logs?.join(" | ") || "";
      return errorResponse("SIMULATION_FAILED", "Wallet transaction simulation failed", 400, {
        details: logs.slice(-240),
      });
    }

    guard.markSpendReconciling(spendReservationId, 120_000);
    broadcastAttempted = true;
    const signature = await connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
    await connection.confirmTransaction(signature, "confirmed");

    let actualSpend = ESTIMATED_WALLET_SPONSOR_LAMPORTS;
    try {
      const confirmed = await connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (confirmed?.meta) {
        const accountKeys = confirmed.transaction.message.getAccountKeys().staticAccountKeys;
        actualSpend = extractNetRelayerLamportSpend({
          accountKeys,
          feePayerBase58: relayer.publicKey.toBase58(),
          preBalances: confirmed.meta.preBalances,
          postBalances: confirmed.meta.postBalances,
          fallbackFeeLamports: confirmed.meta.fee,
        });
      }
    } catch {
      // Keep conservative estimate on delayed tx lookup
    }

    guard.reconcileSpend(spendReservationId, actualSpend);
    spendReservationId = null;

    const clusterQuery = CLUSTER === "mainnet-beta" ? "" : `?cluster=${CLUSTER}`;
    return NextResponse.json({
      signature,
      explorerUrl: `https://explorer.solana.com/tx/${signature}${clusterQuery}`,
    });
  } catch (err: unknown) {
    if (broadcastAttempted && spendReservationId) {
      guard.extendSpendReconciliationLock(spendReservationId, 120_000);
      return errorResponse(
        "SUBMISSION_OUTCOME_UNKNOWN",
        "Transaction broadcast outcome uncertain. Check explorer before retrying.",
        502
      );
    }
    if (spendReservationId) {
      guard.releaseSpendReservation(spendReservationId);
    }
    return errorResponse(
      "BROADCAST_FAILED",
      err instanceof Error ? err.message : "Failed to sponsor wallet transaction",
      500
    );
  }
}
