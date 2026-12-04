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
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import idl from "@/idl/hush_links.json";
import {
  DEVNET_USDC_MINT,
  MAINNET_USDC_MINT,
  PROGRAM_ID,
  RPC_URL,
  deriveHushLinkPda,
  getClusterLabel,
} from "@/lib/hush-links";
import {
  SolanaRelayerGuard,
  extractNetRelayerLamportSpend,
} from "@/lib/solana-relayer-guard";

export const runtime = "nodejs";

const CLUSTER = getClusterLabel();
const KEYPAIR_PATH =
  process.env.RELAYER_KEYPAIR_PATH ||
  "/home/jkt/.config/solana/devnet-deployer.json";
const RELAYER_DB_PATH =
  process.env.RELAYER_DB_PATH || "./.data/relayer-guard.db";

const MAX_COMPUTE_UNITS = 250_000;
const MAX_PRIORITY_MICRO_LAMPORTS = 50_000;
const RELAYER_SPL_FEE = BigInt(process.env.RELAYER_SPL_FEE || "0");
const MIN_FLOAT_LAMPORTS = BigInt(
  process.env.RELAYER_MIN_FLOAT_LAMPORTS || "50000000" // 0.05 SOL
);
const DAILY_SPEND_CAP_LAMPORTS = BigInt(
  process.env.RELAYER_MAX_DAILY_SPEND_LAMPORTS || "100000000" // 0.10 SOL
);

// Worst-case sponsorship estimates before confirmation reconciliation
const ESTIMATED_SOL_CLAIM_LAMPORTS = BigInt(20_000);
const ESTIMATED_SPL_CLAIM_LAMPORTS = BigInt(2_100_000);

const ALLOWED_SPL_MINTS = new Set([
  DEVNET_USDC_MINT.toBase58(),
  MAINNET_USDC_MINT.toBase58(),
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
]);

let cachedRelayer: Keypair | null = null;
let cachedGuard: SolanaRelayerGuard | null = null;

function getRelayerKeypair(): Keypair {
  if (cachedRelayer) return cachedRelayer;
  const raw = JSON.parse(fs.readFileSync(KEYPAIR_PATH, "utf8")) as number[];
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
  if (process.env.TRUSTED_PROXY === "1") {
    const realIp = req.headers.get("x-real-ip")?.trim();
    if (realIp) return realIp;
    const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    if (forwarded) return forwarded;
  }
  return "direct";
}

function decodeRelayerFeeArg(data: Buffer): bigint | null {
  // Layout after 8-byte instruction discriminator: Borsh Option<u64>
  // - 9 bytes total: [0x00] => None (0)
  // - 17 bytes total: [0x01, ...8-byte little-endian u64] => Some(fee)
  if (data.length === 9 && data[8] === 0) {
    return BigInt(0);
  }
  if (data.length === 17 && data[8] === 1) {
    return data.readBigUInt64LE(9);
  }
  return null;
}

export async function GET() {
  try {
    const relayer = getRelayerKeypair();
    const guard = getGuard();
    const connection = new Connection(RPC_URL, "confirmed");
    const balance = BigInt(await connection.getBalance(relayer.publicKey));
    const health = guard.getRelayerHealth(balance);

    return NextResponse.json({
      feePayer: relayer.publicKey.toBase58(),
      programId: PROGRAM_ID.toBase58(),
      cluster: CLUSTER,
      relayerSplFee: RELAYER_SPL_FEE.toString(),
      health,
    });
  } catch (err) {
    console.error("Relayer health/keypair load error:", err);
    return NextResponse.json(
      { error: "Relayer unavailable" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const guard = getGuard();

  // 1. Global circuit breaker (120 / min) & per-IP rate limit (15 / 10 min)
  const globalLimit = guard.consumeRateLimit({
    bucketKey: "global:claim",
    limit: 120,
    windowMs: 60_000,
  });
  if (!globalLimit.allowed) {
    return NextResponse.json(
      { error: "Relayer busy. Please try again shortly." },
      { status: 429 }
    );
  }

  const ip = getClientIp(req);
  const ipLimit = guard.consumeRateLimit({
    bucketKey: `ip:${ip}`,
    limit: 15,
    windowMs: 600_000,
  });
  if (!ipLimit.allowed) {
    return NextResponse.json(
      { error: "Too many claim attempts from this client. Try again in 10 minutes." },
      { status: 429 }
    );
  }

  let reservedLinkPda: string | null = null;
  let spendReservationId: string | null = null;
  let broadcastAttempted = false;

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
    let linkPda: PublicKey | null = null;
    let isSplClaimTx = false;

    for (const ix of tx.instructions) {
      if (ix.programId.equals(ComputeBudgetProgram.programId)) {
        const cbType = ComputeBudgetInstruction.decodeInstructionType(ix);
        if (cbType === "SetComputeUnitLimit") {
          const { units } = ComputeBudgetInstruction.decodeSetComputeUnitLimit(ix);
          if (units <= 0 || units > MAX_COMPUTE_UNITS) {
            return NextResponse.json(
              { error: "Compute unit limit outside allowed relayer bounds" },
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

      const [derivedPda] = deriveHushLinkPda(claimAuthority);
      linkPda = derivedPda;
      isSplClaimTx = isSplClaim;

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
          if (!relayerAtaMeta.pubkey.equals(expectedAta) || !relayerAtaMeta.isWritable) {
            return NextResponse.json(
              { error: "Invalid relayer token account configuration" },
              { status: 400 }
            );
          }
        }
      }

      claimInstructionCount += 1;
    }

    if (claimInstructionCount !== 1 || !linkPda) {
      return NextResponse.json(
        { error: "Transaction must contain exactly one Hush Link claim instruction" },
        { status: 400 }
      );
    }

    const linkPdaBase58 = linkPda.toBase58();

    // 2. Per-link rate limit keyed by canonical Hush Link PDA (5 / 10 min)
    const linkLimit = guard.consumeRateLimit({
      bucketKey: `link:${linkPdaBase58}`,
      limit: 5,
      windowMs: 600_000,
    });
    if (!linkLimit.allowed) {
      return NextResponse.json(
        { error: "Too many attempts on this Hush Link. Try again in 10 minutes." },
        { status: 429 }
      );
    }

    // 3. Check local settled cache + on-chain escrow account before reserving resources
    const localSettled = guard.isClaimSettled(linkPdaBase58);
    if (localSettled.settled) {
      return NextResponse.json(
        { error: "This Hush Link has already been claimed.", signature: localSettled.signature },
        { status: 409 }
      );
    }

    const connection = new Connection(RPC_URL, "confirmed");
    const escrowInfo = await connection.getAccountInfo(linkPda, "confirmed");
    if (!escrowInfo) {
      return NextResponse.json(
        { error: "Escrow link not found on-chain or already settled." },
        { status: 404 }
      );
    }

    // 4. Atomically reserve the Hush Link PDA in-flight
    const reservation = guard.reserveClaim(linkPdaBase58);
    if (reservation.status === "already_settled") {
      return NextResponse.json(
        { error: "This Hush Link has already been claimed.", signature: reservation.signature },
        { status: 409 }
      );
    }
    if (reservation.status === "in_flight") {
      return NextResponse.json(
        { error: "A claim for this Hush Link is already in progress." },
        { status: 429 }
      );
    }
    reservedLinkPda = linkPdaBase58;

    // 5. Reserve worst-case spend against relayer float floor & 24h budget
    const currentBalance = BigInt(await connection.getBalance(relayer.publicKey));
    const estimatedLamports = isSplClaimTx
      ? ESTIMATED_SPL_CLAIM_LAMPORTS
      : ESTIMATED_SOL_CLAIM_LAMPORTS;
    const candidateSpendId = crypto.randomUUID();

    const spendCheck = guard.reserveSpendBudget({
      reservationId: candidateSpendId,
      resourceId: linkPdaBase58,
      estimatedLamports,
      currentBalanceLamports: currentBalance,
    });
    if (!spendCheck.allowed) {
      guard.releaseClaimReservation(linkPdaBase58);
      reservedLinkPda = null;
      return NextResponse.json(
        { error: spendCheck.reason || "Relayer sponsorship temporarily unavailable" },
        { status: 503 }
      );
    }
    spendReservationId = candidateSpendId;

    // 6. Sign with relayer feePayer & verify all signatures
    tx.partialSign(relayer);

    if (!tx.verifySignatures()) {
      guard.releaseSpendReservation(spendReservationId);
      guard.releaseClaimReservation(linkPdaBase58);
      spendReservationId = null;
      reservedLinkPda = null;
      return NextResponse.json(
        { error: "Invalid claim secret signature" },
        { status: 400 }
      );
    }

    // 7. Simulate before broadcast
    const sim = await connection.simulateTransaction(tx);
    if (sim.value.err) {
      guard.releaseSpendReservation(spendReservationId);
      guard.releaseClaimReservation(linkPdaBase58);
      spendReservationId = null;
      reservedLinkPda = null;

      const logs = sim.value.logs?.join(" | ") || "";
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

    // 8. Broadcast & confirm
    const rawTx = tx.serialize();
    broadcastAttempted = true;
    const signature = await connection.sendRawTransaction(rawTx, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });

    await connection.confirmTransaction(signature, "confirmed");

    // 9. Reconcile actual net lamport spend from transaction metadata & mark settled
    let actualSpend = estimatedLamports;
    try {
      const confirmedTx = await connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (confirmedTx?.meta) {
        const accountKeys = confirmedTx.transaction.message.getAccountKeys().staticAccountKeys;
        actualSpend = extractNetRelayerLamportSpend({
          accountKeys,
          feePayerBase58: relayer.publicKey.toBase58(),
          preBalances: confirmedTx.meta.preBalances,
          postBalances: confirmedTx.meta.postBalances,
          fallbackFeeLamports: confirmedTx.meta.fee,
        });
      }
    } catch {
      // Retain conservative estimatedSpend if metadata lookup lags
    }

    guard.reconcileSpend(spendReservationId, actualSpend);
    guard.markClaimSettled(linkPdaBase58, signature);
    spendReservationId = null;
    reservedLinkPda = null;

    const clusterQuery = CLUSTER === "mainnet-beta" ? "" : `?cluster=${CLUSTER}`;
    return NextResponse.json({
      signature,
      explorerUrl: `https://explorer.solana.com/tx/${signature}${clusterQuery}`,
    });
  } catch (err: unknown) {
    if (broadcastAttempted && reservedLinkPda) {
      // Do not immediately release if broadcast was attempted; confirmation may have timed out
      guard.extendClaimReconciliationLock(reservedLinkPda, 120_000);
    } else {
      if (spendReservationId) {
        guard.releaseSpendReservation(spendReservationId);
      }
      if (reservedLinkPda) {
        guard.releaseClaimReservation(reservedLinkPda);
      }
    }

    const message =
      err instanceof Error ? err.message : "Failed to broadcast claim";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
