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
const RPC_TIMEOUT_MS = Number(process.env.RELAYER_RPC_TIMEOUT_MS || "10000");
const CONFIRM_TIMEOUT_MS = Number(
  process.env.RELAYER_CONFIRM_TIMEOUT_MS || "20000"
);

const ESTIMATED_SOL_CLAIM_LAMPORTS = BigInt(20_000);
const ESTIMATED_SPL_CLAIM_LAMPORTS = BigInt(2_100_000);
const ZK_ELGAMA_PROOF_PROGRAM_ID = new PublicKey("ZkE1Gama1Proof11111111111111111111111111111");


const ALLOWED_SPL_MINTS = new Set([
  DEVNET_USDC_MINT.toBase58(),
  MAINNET_USDC_MINT.toBase58(),
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
]);

let cachedRelayer: Keypair | null = null;
let cachedGuard: SolanaRelayerGuard | null = null;
let cachedConnection: Connection | null = null;

class RpcStepTimeoutError extends Error {
  readonly step: string;
  constructor(step: string, timeoutMs: number) {
    super(`RPC step "${step}" timed out after ${timeoutMs}ms`);
    this.name = "RpcStepTimeoutError";
    this.step = step;
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  step: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new RpcStepTimeoutError(step, timeoutMs));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getRelayerKeypair(): Keypair {
  if (cachedRelayer) return cachedRelayer;
  const raw = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ KEYPAIR_PATH, "utf8")) as number[];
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

function getAllowedClaimDiscriminators(): Map<string, Buffer> {
  const allowed = ["claim_sol_link", "claim_spl_link", "claim_confidential_link"];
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
    const connection = getConnection();
    const rawBalance = await withTimeout(
      connection.getBalance(relayer.publicKey),
      RPC_TIMEOUT_MS,
      "getBalance"
    );
    const balance = BigInt(rawBalance);
    const available = guard.isAvailable(balance);

    return NextResponse.json({
      available,
      feePayer: relayer.publicKey.toBase58(),
      programId: PROGRAM_ID.toBase58(),
      cluster: CLUSTER,
      relayerSplFee: RELAYER_SPL_FEE.toString(),
    });
  } catch (err) {
    console.error("Relayer health/keypair load error:", err);
    if (err instanceof RpcStepTimeoutError) {
      return errorResponse(
        "RPC_TIMEOUT",
        "Relayer RPC health check timed out",
        504
      );
    }
    return errorResponse("RELAYER_UNAVAILABLE", "Relayer unavailable", 500);
  }
}

export async function POST(req: NextRequest) {
  const guard = getGuard();

  const globalLimit = guard.consumeRateLimit({
    bucketKey: "global:claim",
    limit: 120,
    windowMs: 60_000,
  });
  if (!globalLimit.allowed) {
    return errorResponse(
      "RATE_LIMITED",
      "Relayer busy. Please try again shortly.",
      429
    );
  }

  const ip = getClientIp(req);
  const ipLimit = guard.consumeRateLimit({
    bucketKey: `ip:${ip}`,
    limit: 15,
    windowMs: 600_000,
  });
  if (!ipLimit.allowed) {
    return errorResponse(
      "RATE_LIMITED",
      "Too many claim attempts from this client. Try again in 10 minutes.",
      429
    );
  }

  let reservedLinkPda: string | null = null;
  let spendReservationId: string | null = null;
  let broadcastAttempted = false;

  try {
    let tx: Transaction;
    try {
      const body = await withTimeout(req.json(), 5_000, "parseRequestBody");
      const txBase64 = body?.transaction;
      if (!txBase64 || typeof txBase64 !== "string" || txBase64.length > 4096) {
        return errorResponse(
          "INVALID_TRANSACTION",
          "Invalid serialized transaction",
          400
        );
      }
      tx = Transaction.from(Buffer.from(txBase64, "base64"));
    } catch (parseErr) {
      if (parseErr instanceof RpcStepTimeoutError) {
        return errorResponse(
          "REQUEST_TIMEOUT",
          "Timed out reading claim request body",
          408
        );
      }
      return errorResponse(
        "INVALID_TRANSACTION",
        "Invalid serialized transaction",
        400
      );
    }

    const relayer = getRelayerKeypair();

    if (!tx.feePayer || !tx.feePayer.equals(relayer.publicKey)) {
      return errorResponse(
        "INVALID_FEE_PAYER",
        "Invalid feePayer on transaction",
        400
      );
    }

    const discMap = getAllowedClaimDiscriminators();
    const solDisc = discMap.get("claim_sol_link");
    const splDisc = discMap.get("claim_spl_link");
    const confDisc = discMap.get("claim_confidential_link");
    let claimInstructionCount = 0;
    let linkPda: PublicKey | null = null;
    let isSplClaimTx = false;
    let isConfidentialClaimTx = false;

    for (const ix of tx.instructions) {
      if (ix.programId.equals(ZK_ELGAMA_PROOF_PROGRAM_ID)) {
        continue;
      }
      if (ix.programId.equals(ComputeBudgetProgram.programId)) {
        const cbType = ComputeBudgetInstruction.decodeInstructionType(ix);
        if (cbType === "SetComputeUnitLimit") {
          const { units } = ComputeBudgetInstruction.decodeSetComputeUnitLimit(ix);
          if (units <= 0 || units > MAX_COMPUTE_UNITS) {
            return errorResponse(
              "INVALID_COMPUTE_BUDGET",
              "Compute unit limit outside allowed relayer bounds",
              400
            );
          }
        } else if (cbType === "SetComputeUnitPrice") {
          const { microLamports } =
            ComputeBudgetInstruction.decodeSetComputeUnitPrice(ix);
          if (microLamports > BigInt(MAX_PRIORITY_MICRO_LAMPORTS)) {
            return errorResponse(
              "INVALID_COMPUTE_BUDGET",
              "Priority fee exceeds relayer cap",
              400
            );
          }
        } else {
          return errorResponse(
            "INVALID_COMPUTE_BUDGET",
            "Unsupported ComputeBudget instruction",
            400
          );
        }
        continue;
      }

      if (!ix.programId.equals(PROGRAM_ID)) {
        return errorResponse(
          "UNAUTHORIZED_PROGRAM",
          "Unauthorized program instruction in claim transaction",
          400
        );
      }

      const disc = ix.data.subarray(0, 8);
      const isSolClaim = solDisc ? solDisc.equals(disc) : false;
      const isSplClaim = splDisc ? splDisc.equals(disc) : false;
      const isConfClaim = confDisc ? confDisc.equals(disc) : false;

      if (!isSolClaim && !isSplClaim && !isConfClaim) {
        return errorResponse(
          "UNSUPPORTED_INSTRUCTION",
          "Only claim instructions may be sponsored by relayer",
          400
        );
      }

      const claimAuthority = ix.keys[1]?.pubkey;
      if (!claimAuthority || claimAuthority.equals(relayer.publicKey)) {
        return errorResponse(
          "MALFORMED_ACCOUNTS",
          "Malformed claim instruction accounts",
          400
        );
      }

      const [derivedPda] = deriveHushLinkPda(claimAuthority);
      linkPda = derivedPda;
      isSplClaimTx = isSplClaim;
      isConfidentialClaimTx = isConfClaim;

      if (isConfClaim) {
        const mintKey = ix.keys[4]?.pubkey;
        const linkMetaKey = ix.keys[5]?.pubkey;
        const proofAccounts = ix.keys.slice(9);

        if (!mintKey || !ALLOWED_SPL_MINTS.has(mintKey.toBase58())) {
          return errorResponse(
            "UNSUPPORTED_MINT",
            "Unsupported token mint for gasless confidential sponsorship",
            400
          );
        }

        if (!linkMetaKey || !linkMetaKey.equals(derivedPda)) {
          return errorResponse(
            "MALFORMED_ACCOUNTS",
            "Hush Link PDA does not match claim authority",
            400
          );
        }

        if (proofAccounts.length !== 3) {
          return errorResponse(
            "MALFORMED_ACCOUNTS",
            "Confidential claim requires exactly 3 proof context accounts",
            400
          );
        }
      }

      if (isSplClaim) {
        const mintKey = ix.keys[5]?.pubkey;
        if (!mintKey || !ALLOWED_SPL_MINTS.has(mintKey.toBase58())) {
          return errorResponse(
            "UNSUPPORTED_MINT",
            "Unsupported SPL token mint for gasless sponsorship",
            400
          );
        }

        const decodedFee = decodeRelayerFeeArg(ix.data);
        if (decodedFee === null || decodedFee !== RELAYER_SPL_FEE) {
          return errorResponse(
            "INVALID_RELAYER_FEE",
            "Invalid relayer fee on SPL claim instruction",
            400
          );
        }

        const relayerAtaMeta = ix.keys[10];
        if (!relayerAtaMeta) {
          return errorResponse(
            "MALFORMED_ACCOUNTS",
            "Missing relayer token account on SPL claim instruction",
            400
          );
        }

        if (RELAYER_SPL_FEE > BigInt(0)) {
          const expectedAta = getAssociatedTokenAddressSync(
            mintKey,
            relayer.publicKey,
            true
          );
          if (!relayerAtaMeta.pubkey.equals(expectedAta) || !relayerAtaMeta.isWritable) {
            return errorResponse(
              "MALFORMED_ACCOUNTS",
              "Invalid relayer token account configuration",
              400
            );
          }
        }
      }

      claimInstructionCount += 1;
    }

    if (claimInstructionCount !== 1 || !linkPda) {
      return errorResponse(
        "INVALID_INSTRUCTION_COUNT",
        "Transaction must contain exactly one Hush Link claim instruction",
        400
      );
    }

    const linkPdaBase58 = linkPda.toBase58();

    const linkLimit = guard.consumeRateLimit({
      bucketKey: `link:${linkPdaBase58}`,
      limit: 5,
      windowMs: 600_000,
    });
    if (!linkLimit.allowed) {
      return errorResponse(
        "RATE_LIMITED",
        "Too many attempts on this Hush Link. Try again in 10 minutes.",
        429
      );
    }

    tx.partialSign(relayer);
    if (!tx.verifySignatures()) {
      return errorResponse(
        "INVALID_SIGNATURE",
        "Invalid claim secret signature",
        400
      );
    }

    const localSettled = guard.isClaimSettled(linkPdaBase58);
    if (localSettled.settled) {
      return errorResponse(
        "ALREADY_CLAIMED",
        "This Hush Link has already been claimed.",
        409,
        { signature: localSettled.signature }
      );
    }

    const connection = getConnection();
    const escrowInfo = await withTimeout(
      connection.getAccountInfo(linkPda, "confirmed"),
      RPC_TIMEOUT_MS,
      "getAccountInfo"
    );
    if (!escrowInfo) {
      return errorResponse(
        "LINK_NOT_FOUND",
        "Escrow link not found on-chain or already settled.",
        404
      );
    }

    const reservation = guard.reserveClaim(linkPdaBase58);
    if (reservation.status === "already_settled") {
      return errorResponse(
        "ALREADY_CLAIMED",
        "This Hush Link has already been claimed.",
        409,
        { signature: reservation.signature }
      );
    }
    if (reservation.status === "in_flight") {
      return errorResponse(
        "CLAIM_IN_PROGRESS",
        "A claim for this Hush Link is already in progress.",
        429
      );
    }
    reservedLinkPda = linkPdaBase58;

    const currentBalance = BigInt(
      await withTimeout(
        connection.getBalance(relayer.publicKey),
        RPC_TIMEOUT_MS,
        "getBalance"
      )
    );
    const estimatedLamports =
      isSplClaimTx || isConfidentialClaimTx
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
      return errorResponse(
        "RELAYER_BUDGET_EXHAUSTED",
        spendCheck.reason || "Relayer sponsorship temporarily unavailable",
        503
      );
    }
    spendReservationId = candidateSpendId;

    const sim = await withTimeout(
      connection.simulateTransaction(tx),
      RPC_TIMEOUT_MS,
      "simulateTransaction"
    );
    if (sim.value.err) {
      guard.releaseSpendReservation(spendReservationId);
      guard.releaseClaimReservation(linkPdaBase58);
      spendReservationId = null;
      reservedLinkPda = null;

      const logs = sim.value.logs?.join(" | ") || "";
      if (logs.includes("LinkExpired")) {
        return errorResponse(
          "LINK_EXPIRED",
          "This Hush Link has expired.",
          400
        );
      }
      return errorResponse(
        "SIMULATION_FAILED",
        "Claim simulation failed",
        400,
        { details: logs.slice(-240) }
      );
    }

    const rawTx = tx.serialize();
    // Persist 'reconciling' state before network broadcast so a crash mid-send cannot drop spend/claim locks
    guard.markClaimReconciling(linkPdaBase58, 120_000);
    guard.markSpendReconciling(spendReservationId, 120_000);
    broadcastAttempted = true;
    const signature = await withTimeout(
      connection.sendRawTransaction(rawTx, {
        skipPreflight: false,
        preflightCommitment: "confirmed",
      }),
      RPC_TIMEOUT_MS,
      "sendRawTransaction"
    );

    await withTimeout(
      connection.confirmTransaction(signature, "confirmed"),
      CONFIRM_TIMEOUT_MS,
      "confirmTransaction"
    );

    let actualSpend = estimatedLamports;
    try {
      const confirmedTx = await withTimeout(
        connection.getTransaction(signature, {
          commitment: "confirmed",
          maxSupportedTransactionVersion: 0,
        }),
        RPC_TIMEOUT_MS,
        "getTransaction"
      );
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
      // Retain conservative estimatedLamports if metadata lookup lags
    }

    guard.reconcileSpend(spendReservationId, actualSpend);
    guard.markClaimSettled(linkPdaBase58, signature);
    spendReservationId = null;
    reservedLinkPda = null;

    const clusterQuery = CLUSTER === "mainnet-beta" ? "" : `?cluster=${CLUSTER}`;
    return NextResponse.json({
      signature,
      explorerUrl: `https://explorer.solana.com/tx/${signature}${clusterQuery}`,
      ...(isConfidentialClaimTx ? { pendingBalanceApplied: false } : {}),
    });
  } catch (err: unknown) {
    if (broadcastAttempted) {
      if (reservedLinkPda) {
        guard.extendClaimReconciliationLock(reservedLinkPda, 120_000);
      }
      if (spendReservationId) {
        guard.extendSpendReconciliationLock(spendReservationId, 120_000);
      }
      console.error("Relayer claim post-broadcast error:", err);
      const isTimeout = err instanceof RpcStepTimeoutError;
      return errorResponse(
        "SUBMISSION_OUTCOME_UNKNOWN",
        isTimeout
          ? "Transaction broadcast timed out waiting for confirmation. Verify link status before retrying."
          : "Transaction broadcast outcome is uncertain. Verify link status before retrying.",
        isTimeout ? 504 : 502
      );
    }

    if (spendReservationId) {
      guard.releaseSpendReservation(spendReservationId);
    }
    if (reservedLinkPda) {
      guard.releaseClaimReservation(reservedLinkPda);
    }

    console.error("Relayer claim pre-broadcast error:", err);
    if (err instanceof RpcStepTimeoutError) {
      return errorResponse(
        "RPC_TIMEOUT",
        "Solana RPC timed out before claim broadcast",
        504
      );
    }
    return errorResponse(
      "BROADCAST_FAILED",
      "Failed to broadcast claim transaction",
      500
    );
  }
}
