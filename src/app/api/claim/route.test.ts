import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import type { NextRequest } from "next/server";
import idl from "@/idl/hush_links.json";
import { PROGRAM_ID, deriveHushLinkPda } from "@/lib/hush-links";

interface RouteModule {
  GET: () => Promise<Response>;
  POST: (req: NextRequest) => Promise<Response>;
}

interface IdlAccountMeta {
  name: string;
  writable?: boolean;
  signer?: boolean;
  address?: string;
}

interface IdlIxMeta {
  name: string;
  discriminator: number[];
  accounts?: IdlAccountMeta[];
}

function createTempEnv(rpcTimeoutMs = 40, confirmTimeoutMs = 60) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hush-claim-route-"));
  const relayer = Keypair.generate();
  const keypairPath = path.join(dir, "relayer.json");
  fs.writeFileSync(
    keypairPath,
    JSON.stringify(Array.from(relayer.secretKey))
  );

  process.env.RELAYER_KEYPAIR_PATH = keypairPath;
  process.env.RELAYER_DB_PATH = path.join(dir, "guard.db");
  process.env.RELAYER_RPC_TIMEOUT_MS = String(rpcTimeoutMs);
  process.env.RELAYER_CONFIRM_TIMEOUT_MS = String(confirmTimeoutMs);

  return {
    dir,
    relayer,
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function loadFreshRoute(dir: string, tag: string): Promise<RouteModule> {
  const compiled = "/tmp/claim-route-test/src/app/api/claim/route.js";
  if (fs.existsSync(compiled)) {
    const src = fs.readFileSync(compiled, "utf8");
    const uniqueCopy = path.join(dir, `route-${tag}.js`);
    fs.writeFileSync(uniqueCopy, `${src}\n// ${tag}\n`, "utf8");
    return (await import(uniqueCopy)) as RouteModule;
  }
  const fallback = path.resolve(process.cwd(), "src/app/api/claim/route.ts");
  return (await import(fallback)) as RouteModule;
}

function makePost(url: string, body: unknown, ip: string): NextRequest {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-forwarded-for": ip,
    },
    body: raw,
  }) as unknown as NextRequest;
}

function buildClaimSolTx(relayerPubkey: PublicKey, claimKeypair: Keypair) {
  const meta = (idl as { instructions: IdlIxMeta[] }).instructions.find(
    (ix) => ix.name === "claim_sol_link"
  );
  assert.ok(meta, "claim_sol_link missing from IDL");

  const [linkPda] = deriveHushLinkPda(claimKeypair.publicKey);
  const maker = Keypair.generate().publicKey;
  const recipient = Keypair.generate().publicKey;

  const keys = (meta.accounts || []).map((acc, idx) => {
    let pubkey = Keypair.generate().publicKey;
    if (idx === 0) pubkey = relayerPubkey;
    else if (idx === 1) pubkey = claimKeypair.publicKey;
    else if (idx === 2) pubkey = maker;
    else if (idx === 3) pubkey = recipient;
    else if (idx === 4 && acc.address) pubkey = new PublicKey(acc.address);
    else if (idx === 5) pubkey = linkPda;

    return {
      pubkey,
      isSigner: Boolean(acc.signer),
      isWritable: Boolean(acc.writable),
    };
  });

  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys,
    data: Buffer.from(meta.discriminator),
  });

  const tx = new Transaction({
    feePayer: relayerPubkey,
    recentBlockhash: "11111111111111111111111111111111",
  }).add(ix);

  tx.partialSign(claimKeypair);
  return tx.serialize({ requireAllSignatures: false }).toString("base64");
}

test("GET returns relayer health and 504 RPC_TIMEOUT on stall", async () => {
  const env = createTempEnv(35, 60);
  const origGetBalance = Connection.prototype.getBalance;
  try {
    Connection.prototype.getBalance = async () => 100_000_000;
    const route = await loadFreshRoute(env.dir, "get_ok");
    const okRes = await route.GET();
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as {
      available: boolean;
      feePayer: string;
    };
    assert.equal(okBody.available, true);
    assert.equal(okBody.feePayer, env.relayer.publicKey.toBase58());

    Connection.prototype.getBalance = () => new Promise<number>(() => {});
    const slowRes = await route.GET();
    assert.equal(slowRes.status, 504);
    const slowBody = (await slowRes.json()) as { code?: string };
    assert.equal(slowBody.code, "RPC_TIMEOUT");
  } finally {
    Connection.prototype.getBalance = origGetBalance;
    env.cleanup();
  }
});

test("POST returns structured error codes for validation and missing link", async () => {
  const env = createTempEnv(50, 80);
  const origGetAccountInfo = Connection.prototype.getAccountInfo;
  try {
    Connection.prototype.getAccountInfo = async () => null;
    const route = await loadFreshRoute(env.dir, "post_val");

    const badJson = await route.POST(
      makePost("http://localhost/api/claim", "{bad", "198.51.100.21")
    );
    assert.equal(badJson.status, 400);
    const badJsonBody = (await badJson.json()) as { code?: string };
    assert.equal(badJsonBody.code, "INVALID_TRANSACTION");

    const badFeeTx = new Transaction({
      feePayer: Keypair.generate().publicKey,
      recentBlockhash: "11111111111111111111111111111111",
    })
      .serialize({ requireAllSignatures: false })
      .toString("base64");
    const badFee = await route.POST(
      makePost(
        "http://localhost/api/claim",
        { transaction: badFeeTx },
        "198.51.100.22"
      )
    );
    assert.equal(badFee.status, 400);
    const badFeeBody = (await badFee.json()) as { code?: string };
    assert.equal(badFeeBody.code, "INVALID_FEE_PAYER");

    const txBase64 = buildClaimSolTx(env.relayer.publicKey, Keypair.generate());
    const missing = await route.POST(
      makePost(
        "http://localhost/api/claim",
        { transaction: txBase64 },
        "198.51.100.23"
      )
    );
    assert.equal(missing.status, 404);
    const missingBody = (await missing.json()) as { code?: string };
    assert.equal(missingBody.code, "LINK_NOT_FOUND");
  } finally {
    Connection.prototype.getAccountInfo = origGetAccountInfo;
    env.cleanup();
  }
});

test("POST handles pre-broadcast RPC_TIMEOUT and post-broadcast lock state", async () => {
  const env = createTempEnv(35, 45);
  const origGetBalance = Connection.prototype.getBalance;
  const origGetAccountInfo = Connection.prototype.getAccountInfo;
  const origSimulate = Connection.prototype.simulateTransaction;
  const origSendRaw = Connection.prototype.sendRawTransaction;
  const origConfirm = Connection.prototype.confirmTransaction;

  try {
    Connection.prototype.getAccountInfo = () => new Promise(() => {});
    const route = await loadFreshRoute(env.dir, "post_locks");
    const txBase64 = buildClaimSolTx(env.relayer.publicKey, Keypair.generate());

    const preTimeout = await route.POST(
      makePost(
        "http://localhost/api/claim",
        { transaction: txBase64 },
        "198.51.100.31"
      )
    );
    assert.equal(preTimeout.status, 504);
    const preBody = (await preTimeout.json()) as { code?: string };
    assert.equal(preBody.code, "RPC_TIMEOUT");

    Connection.prototype.getAccountInfo = async () => ({
      executable: false,
      owner: PROGRAM_ID,
      lamports: 20_000_000,
      data: Buffer.alloc(120),
      rentEpoch: 0,
    });
    Connection.prototype.getBalance = async () => 100_000_000;
    Connection.prototype.simulateTransaction = (async () => ({
      context: { slot: 1 },
      value: { err: null, logs: [] },
    })) as unknown as Connection["simulateTransaction"];
    Connection.prototype.sendRawTransaction = async () => "5".repeat(88);
    Connection.prototype.confirmTransaction = () => new Promise(() => {});

    const postTimeout = await route.POST(
      makePost(
        "http://localhost/api/claim",
        { transaction: txBase64 },
        "198.51.100.32"
      )
    );
    assert.equal(postTimeout.status, 504);
    const postBody = (await postTimeout.json()) as { code?: string };
    assert.equal(postBody.code, "SUBMISSION_OUTCOME_UNKNOWN");

    const retry = await route.POST(
      makePost(
        "http://localhost/api/claim",
        { transaction: txBase64 },
        "198.51.100.33"
      )
    );
    assert.equal(retry.status, 429);
    const retryBody = (await retry.json()) as { code?: string };
    assert.equal(retryBody.code, "CLAIM_IN_PROGRESS");
  } finally {
    Connection.prototype.getBalance = origGetBalance;
    Connection.prototype.getAccountInfo = origGetAccountInfo;
    Connection.prototype.simulateTransaction = origSimulate;
    Connection.prototype.sendRawTransaction = origSendRaw;
    Connection.prototype.confirmTransaction = origConfirm;
    env.cleanup();
  }
});

function buildClaimConfidentialTx(
  relayerPubkey: PublicKey,
  claimKeypair: Keypair,
  options?: {
    mint?: PublicKey;
    proofCount?: number;
  }
) {
  const meta = (idl as { instructions: IdlIxMeta[] }).instructions.find(
    (ix) => ix.name === "claim_confidential_link"
  );
  assert.ok(meta, "claim_confidential_link missing from IDL");

  const [linkPda] = deriveHushLinkPda(claimKeypair.publicKey);
  const maker = Keypair.generate().publicKey;
  const recipient = Keypair.generate().publicKey;
  const mint =
    options?.mint ??
    new PublicKey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
  const proofCount = options?.proofCount ?? 3;

  const keys = (meta.accounts || []).map((acc, idx) => {
    let pubkey = Keypair.generate().publicKey;
    if (idx === 0) pubkey = relayerPubkey;
    else if (idx === 1) pubkey = claimKeypair.publicKey;
    else if (idx === 2) pubkey = maker;
    else if (idx === 3) pubkey = recipient;
    else if (idx === 4) pubkey = mint;
    else if (idx === 5) pubkey = linkPda;

    return {
      pubkey,
      isSigner: Boolean(acc.signer),
      isWritable: Boolean(acc.writable),
    };
  });

  for (let i = 0; i < proofCount; i++) {
    keys.push({
      pubkey: Keypair.generate().publicKey,
      isSigner: false,
      isWritable: true,
    });
  }

  const payload = Buffer.from([1, 2, 3, 4]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(payload.length, 0);
  const data = Buffer.concat([Buffer.from(meta.discriminator), lenBuf, payload]);

  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys,
    data,
  });

  const tx = new Transaction({
    feePayer: relayerPubkey,
    recentBlockhash: "11111111111111111111111111111111",
  }).add(ix);

  tx.partialSign(claimKeypair);
  return tx.serialize({ requireAllSignatures: false }).toString("base64");
}

test("POST validates claim_confidential_link mint, 3 proof accounts, and pendingBalanceApplied flag", async () => {
  const env = createTempEnv(100, 100);
  const origGetBalance = Connection.prototype.getBalance;
  const origGetAccountInfo = Connection.prototype.getAccountInfo;
  const origSimulate = Connection.prototype.simulateTransaction;
  const origSendRaw = Connection.prototype.sendRawTransaction;
  const origConfirm = Connection.prototype.confirmTransaction;

  try {
    const route = await loadFreshRoute(env.dir, "conf_claim");

    // 1. Reject fewer than 3 proof context accounts
    const badProofTx = buildClaimConfidentialTx(
      env.relayer.publicKey,
      Keypair.generate(),
      { proofCount: 2 }
    );
    const badProofRes = await route.POST(
      makePost(
        "http://localhost/api/claim",
        { transaction: badProofTx },
        "198.51.100.41"
      )
    );
    assert.equal(badProofRes.status, 400);
    const badProofBody = (await badProofRes.json()) as { code?: string };
    assert.equal(badProofBody.code, "MALFORMED_ACCOUNTS");

    // 2. Reject non-allowlisted mint
    const badMintTx = buildClaimConfidentialTx(
      env.relayer.publicKey,
      Keypair.generate(),
      { mint: Keypair.generate().publicKey, proofCount: 3 }
    );
    const badMintRes = await route.POST(
      makePost(
        "http://localhost/api/claim",
        { transaction: badMintTx },
        "198.51.100.42"
      )
    );
    assert.equal(badMintRes.status, 400);
    const badMintBody = (await badMintRes.json()) as { code?: string };
    assert.equal(badMintBody.code, "UNSUPPORTED_MINT");

    // 3. Accept valid confidential claim with 3 proof context accounts and return pendingBalanceApplied: false
    Connection.prototype.getAccountInfo = async () => ({
      executable: false,
      owner: PROGRAM_ID,
      lamports: 20_000_000,
      data: Buffer.alloc(120),
      rentEpoch: 0,
    });
    Connection.prototype.getBalance = async () => 100_000_000;
    Connection.prototype.simulateTransaction = (async () => ({
      context: { slot: 1 },
      value: { err: null, logs: [] },
    })) as unknown as Connection["simulateTransaction"];
    Connection.prototype.sendRawTransaction = async () => "A".repeat(88);
    Connection.prototype.confirmTransaction = (async () => ({
      context: { slot: 1 },
      value: { err: null },
    })) as unknown as Connection["confirmTransaction"];

    const okTx = buildClaimConfidentialTx(
      env.relayer.publicKey,
      Keypair.generate(),
      { proofCount: 3 }
    );
    const okRes = await route.POST(
      makePost(
        "http://localhost/api/claim",
        { transaction: okTx },
        "198.51.100.43"
      )
    );
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as {
      signature?: string;
      pendingBalanceApplied?: boolean;
    };
    assert.equal(okBody.signature, "A".repeat(88));
    assert.equal(okBody.pendingBalanceApplied, false);
  } finally {
    Connection.prototype.getBalance = origGetBalance;
    Connection.prototype.getAccountInfo = origGetAccountInfo;
    Connection.prototype.simulateTransaction = origSimulate;
    Connection.prototype.sendRawTransaction = origSendRaw;
    Connection.prototype.confirmTransaction = origConfirm;
    env.cleanup();
  }
});
