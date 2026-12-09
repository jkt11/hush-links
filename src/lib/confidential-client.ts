import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  buildCancelConfidentialLinkIx,
  buildClaimConfidentialLinkIx,
  TOKEN_2022_PROGRAM_ID,
} from "@/lib/hush-links";

export interface PreparedConfidentialPayload {
  instructionData: Uint8Array;
  proofContextAccounts: [PublicKey, PublicKey, PublicKey];
}

export interface ConfidentialClaimFlowParams {
  connection: Connection;
  claimKeypair: Keypair;
  maker: PublicKey;
  recipient: PublicKey;
  mint: PublicKey;
  prepared: PreparedConfidentialPayload;
  buildApplyPendingBalanceIx: (params: {
    owner: PublicKey;
    mint: PublicKey;
  }) => Promise<TransactionInstruction>;
  signApplyPendingTx: (tx: Transaction) => Promise<Transaction>;
  onStageChange?: (
    stage: "claiming" | "applying_pending" | "completed"
  ) => void;
}

export async function runConfidentialClaimFlow(
  params: ConfidentialClaimFlowParams
): Promise<{
  claimSignature: string;
  applyPendingSignature: string;
  pendingBalanceApplied: boolean;
}> {
  params.onStageChange?.("claiming");

  const healthRes = await fetch("/api/claim", { method: "GET" });
  if (!healthRes.ok) {
    throw new Error(`Relayer unavailable (${healthRes.status})`);
  }
  const health = (await healthRes.json()) as { feePayer: string };
  const relayerFeePayer = new PublicKey(health.feePayer);

  const claimIx = buildClaimConfidentialLinkIx({
    feePayer: relayerFeePayer,
    claimAuthority: params.claimKeypair.publicKey,
    maker: params.maker,
    recipient: params.recipient,
    mint: params.mint,
    confidentialTransferIxData: params.prepared.instructionData,
    proofContextAccounts: params.prepared.proofContextAccounts,
    tokenProgramId: TOKEN_2022_PROGRAM_ID,
  });

  const { blockhash, lastValidBlockHeight } =
    await params.connection.getLatestBlockhash("confirmed");

  const tx = new Transaction({
    feePayer: relayerFeePayer,
    blockhash,
    lastValidBlockHeight,
  }).add(claimIx);

  tx.partialSign(params.claimKeypair);

  const claimRes = await fetch("/api/claim", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      transaction: tx
        .serialize({ requireAllSignatures: false })
        .toString("base64"),
    }),
  });

  const claimBody = (await claimRes.json()) as {
    signature?: string;
    pendingBalanceApplied?: boolean;
    error?: string;
    code?: string;
  };

  if (!claimRes.ok || !claimBody.signature) {
    throw new Error(
      claimBody.error || claimBody.code || "Confidential claim failed"
    );
  }

  await params.connection.confirmTransaction(
    {
      signature: claimBody.signature,
      blockhash,
      lastValidBlockHeight,
    },
    "confirmed"
  );

  params.onStageChange?.("applying_pending");

  const applyIx = await params.buildApplyPendingBalanceIx({
    owner: params.recipient,
    mint: params.mint,
  });

  const applyLatest = await params.connection.getLatestBlockhash("confirmed");
  const applyTx = new Transaction({
    feePayer: params.recipient,
    blockhash: applyLatest.blockhash,
    lastValidBlockHeight: applyLatest.lastValidBlockHeight,
  }).add(applyIx);

  const signedApplyTx = await params.signApplyPendingTx(applyTx);
  const applyPendingSignature = await params.connection.sendRawTransaction(
    signedApplyTx.serialize()
  );

  await params.connection.confirmTransaction(
    {
      signature: applyPendingSignature,
      blockhash: applyLatest.blockhash,
      lastValidBlockHeight: applyLatest.lastValidBlockHeight,
    },
    "confirmed"
  );

  params.onStageChange?.("completed");

  return {
    claimSignature: claimBody.signature,
    applyPendingSignature,
    pendingBalanceApplied: true,
  };
}

export async function runConfidentialRecallFlow(params: {
  connection: Connection;
  caller: PublicKey;
  maker: PublicKey;
  mint: PublicKey;
  claimPubkey: PublicKey;
  prepared: PreparedConfidentialPayload;
  signAndSendRecallTx: (tx: Transaction) => Promise<string>;
  buildApplyPendingBalanceIx?: (params: {
    owner: PublicKey;
    mint: PublicKey;
  }) => Promise<TransactionInstruction>;
  signApplyPendingTx?: (tx: Transaction) => Promise<Transaction>;
}): Promise<{ recallSignature: string; applyPendingSignature?: string }> {
  const cancelIx = buildCancelConfidentialLinkIx({
    caller: params.caller,
    maker: params.maker,
    mint: params.mint,
    claimPubkey: params.claimPubkey,
    confidentialRecallIxData: params.prepared.instructionData,
    proofContextAccounts: params.prepared.proofContextAccounts,
    tokenProgramId: TOKEN_2022_PROGRAM_ID,
  });

  const latest = await params.connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer: params.caller,
    blockhash: latest.blockhash,
    lastValidBlockHeight: latest.lastValidBlockHeight,
  }).add(cancelIx);

  const recallSignature = await params.signAndSendRecallTx(tx);
  await params.connection.confirmTransaction(
    {
      signature: recallSignature,
      blockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight,
    },
    "confirmed"
  );

  if (!params.buildApplyPendingBalanceIx || !params.signApplyPendingTx) {
    return { recallSignature };
  }

  const applyIx = await params.buildApplyPendingBalanceIx({
    owner: params.maker,
    mint: params.mint,
  });

  const applyLatest = await params.connection.getLatestBlockhash("confirmed");
  const applyTx = new Transaction({
    feePayer: params.maker,
    blockhash: applyLatest.blockhash,
    lastValidBlockHeight: applyLatest.lastValidBlockHeight,
  }).add(applyIx);

  const signedApplyTx = await params.signApplyPendingTx(applyTx);
  const applyPendingSignature = await params.connection.sendRawTransaction(
    signedApplyTx.serialize()
  );

  await params.connection.confirmTransaction(
    {
      signature: applyPendingSignature,
      blockhash: applyLatest.blockhash,
      lastValidBlockHeight: applyLatest.lastValidBlockHeight,
    },
    "confirmed"
  );

  return { recallSignature, applyPendingSignature };
}
