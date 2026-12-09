import { readFileSync } from "node:fs";
try {
  for (const line of readFileSync(new URL("../.env", import.meta.url), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}

import { homedir } from "node:os";
import { createHash } from "node:crypto";
import {
  address,
  createClient,
  createKeyPairSignerFromBytes,
  generateKeyPairSigner,
  none,
  some,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  TOKEN_2022_PROGRAM_ADDRESS,
  extension,
  fetchToken,
  findAssociatedTokenPda,
  getConfidentialDepositInstruction,
  getInitializeConfidentialTransferMintInstruction,
  getInitializeMintInstruction,
  getMintSize,
  getMintToInstruction,
} from "@solana-program/token-2022";
import {
  decryptConfidentialTransferBalance,
  deriveConfidentialKeys,
  getApplyConfidentialPendingBalanceInstructionFromToken,
  getConfidentialTransferInstructionPlan,
  getCreateConfidentialTransferAccountInstructionPlan,
} from "@solana-program/token-2022/confidential";
import { AeKey, ElGamalKeypair, ElGamalSecretKey } from "@solana/zk-sdk";
import {
  AccountMeta,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";

const useLocalnetFlag = process.argv.includes("--localnet");
const envRpc = process.env.SOLANA_RPC_URL?.trim();
const RPC_URL =
  useLocalnetFlag || !envRpc
    ? "http://127.0.0.1:8899"
    : envRpc;

const KEYPAIR_PATH = (
  process.env.MAKER_KEYPAIR_PATH ?? "~/.config/solana/devnet-deployer.json"
).replace(/^~(?=\/|$)/, homedir());
const PROGRAM_ID = new PublicKey("TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak");
const isLocal = RPC_URL.includes("127.0.0.1") || RPC_URL.includes("localhost");
const pause = (ms = isLocal ? 150 : 1_500) => new Promise((r) => setTimeout(r, ms));

function ixDisc(name: string): Buffer {
  return createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
}

function encodeU64LE(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
}

function encodeI64LE(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(n);
  return b;
}

function encodeVecBytes(data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32LE(data.length);
  return Buffer.concat([len, Buffer.from(data)]);
}

function deriveHushLinkPda(claimPubkey: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("hush_link"), claimPubkey.toBuffer()],
    PROGRAM_ID
  );
}

function deriveAta(mint: PublicKey, owner: PublicKey): PublicKey {
  const [ata] = PublicKey.findProgramAddressSync(
    [
      owner.toBuffer(),
      new PublicKey(TOKEN_2022_PROGRAM_ADDRESS).toBuffer(),
      mint.toBuffer(),
    ],
    new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ADDRESS)
  );
  return ata;
}

function makePdaAuthorityStub(pda: PublicKey): KeyPairSigner {
  const addr = address(pda.toBase58());
  return {
    address: addr,
    signMessages: async () => {
      throw new Error("PDA authority signs on-chain via invoke_signed");
    },
    signTransactions: async () => {
      throw new Error("PDA authority signs on-chain via invoke_signed");
    },
  } as unknown as KeyPairSigner;
}

async function deriveKeys(owner: KeyPairSigner) {
  const { aeKey, elgamalKeypair } = await deriveConfidentialKeys({ signer: owner });
  const elgamalSecretKey = ElGamalSecretKey.fromBytes(elgamalKeypair.secretKey);
  return {
    elgamalPubkey: elgamalKeypair.elgamalPubkey,
    elgamalKeypair: ElGamalKeypair.fromSecretKey(elgamalSecretKey),
    elgamalSecretKey,
    aesKey: AeKey.fromBytes(aeKey),
  };
}
type Keys = Awaited<ReturnType<typeof deriveKeys>>;

async function logBal(label: string, rpc: any, ata: Address, keys: Keys) {
  try {
    const acct = await fetchToken(rpc, ata);
    const c = decryptConfidentialTransferBalance({
      tokenAccount: acct.data,
      elgamalSecretKey: keys.elgamalSecretKey,
      aesKey: keys.aesKey,
    });
    console.log(
      `  [${label}] public=${acct.data.amount} | conf_avail=${c.availableBalance} | conf_pend=${c.pendingBalance}`
    );
    return acct;
  } catch (err: any) {
    console.log(`  [${label}] closed or unavailable (${err?.message ?? err})`);
    return null;
  }
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; i < 5; i++) {
    try {
      return await fn();
    } catch (e: any) {
      const msg = String(e?.message ?? e) + String(e?.cause?.message ?? "");
      if (i === 4 || !msg.includes("429")) throw e;
      await pause(10_000);
    }
  }
  throw new Error("unreachable");
}

function flattenInstructions(planOrIxs: any): Instruction[] {
  if (!planOrIxs) return [];
  if (Array.isArray(planOrIxs)) {
    return planOrIxs.flatMap(flattenInstructions);
  }
  if (typeof planOrIxs === "object") {
    if ("programAddress" in planOrIxs) {
      return [planOrIxs as Instruction];
    }
    if ("instruction" in planOrIxs && planOrIxs.instruction) {
      return flattenInstructions(planOrIxs.instruction);
    }
    if ("instructions" in planOrIxs && Array.isArray(planOrIxs.instructions)) {
      return planOrIxs.instructions.flatMap(flattenInstructions);
    }
    if ("plans" in planOrIxs && Array.isArray(planOrIxs.plans)) {
      return planOrIxs.plans.flatMap(flattenInstructions);
    }
    if ("plan" in planOrIxs && planOrIxs.plan) {
      return flattenInstructions(planOrIxs.plan);
    }
    if ("transactionPlan" in planOrIxs) {
      return flattenInstructions(planOrIxs.transactionPlan);
    }
  }
  return [];
}

function kitIxToLegacy(ix: Instruction): TransactionInstruction {
  const keys: AccountMeta[] = (ix.accounts ?? []).map((a: any) => ({
    pubkey: new PublicKey(a.address),
    isSigner: Boolean(a.role === 2 || a.role === 3 || a.isSigner),
    isWritable: Boolean(a.role === 1 || a.role === 3 || a.isWritable),
  }));
  return new TransactionInstruction({
    programId: new PublicKey(ix.programAddress),
    keys,
    data: ix.data ? Buffer.from(ix.data) : Buffer.alloc(0),
  });
}

async function sendSingleBatch(
  conn: Connection,
  payerKp: Keypair,
  signers: Keypair[],
  batch: TransactionInstruction[],
  kitSigners: any[] = []
): Promise<string> {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
      const msg = new TransactionMessage({
        payerKey: payerKp.publicKey,
        recentBlockhash: blockhash,
        instructions: batch,
      }).compileToV0Message();
      const tx = new VersionedTransaction(msg);
      const requiredPubkeys = new Set(
        tx.message.staticAccountKeys
          .slice(0, tx.message.header.numRequiredSignatures)
          .map((k) => k.toBase58())
      );
      const kpSigners = [
        payerKp,
        ...signers.filter(
          (s) => !s.publicKey.equals(payerKp.publicKey) && requiredPubkeys.has(s.publicKey.toBase58())
        ),
      ];
      const msgBytes = tx.message.serialize();
      for (const ks of kitSigners) {
        if (ks?.keyPair?.privateKey && typeof ks.address === "string") {
          const pub = new PublicKey(ks.address);
          if (requiredPubkeys.has(pub.toBase58()) && !kpSigners.some((k) => k.publicKey.equals(pub))) {
            const sigBuf = await crypto.subtle.sign("Ed25519", ks.keyPair.privateKey, msgBytes);
            tx.addSignature(pub, new Uint8Array(sigBuf));
          }
        }
      }
      tx.sign(kpSigners);
      const raw = tx.serialize();
      if (raw.length > 1232) {
        throw new RangeError(`Serialized tx size ${raw.length} exceeds 1232-byte limit`);
      }
      let sig: string;
      try {
        sig = await conn.sendTransaction(tx, { skipPreflight: false });
      } catch (e: any) {
        if (typeof e?.getLogs === "function") {
          console.error("SendTransactionError getLogs():", await e.getLogs());
        }
        throw e;
      }
      await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
      return sig;
    } catch (err: any) {
      const msg = String(err?.message ?? err) + String(err?.cause?.message ?? "");
      const transient =
        msg.includes("Blockhash not found") ||
        msg.includes("429") ||
        msg.includes("Node is behind");
      if (!transient || attempt === 5) throw err;
      await pause(1200);
    }
  }
  throw new Error("unreachable");
}
async function sendLegacyIxs(
  conn: Connection,
  payerKp: Keypair,
  signers: Keypair[],
  ixs: TransactionInstruction[],
  kitSigners: any[] = []
): Promise<string> {
  if (ixs.length === 0) return "";
  try {
    return await sendSingleBatch(conn, payerKp, signers, ixs, kitSigners);
  } catch (err: any) {
    const isOverrun =
      err instanceof RangeError ||
      String(err?.message ?? "").includes("overruns Uint8Array") ||
      String(err?.message ?? "").includes("exceeds 1232-byte limit");
    if (!isOverrun || ixs.length <= 1) {
      if (isOverrun && ixs.length === 1) {
        console.error(
        );
      }
      throw err;
    }
    console.log(
      `[INFO] Splitting ${ixs.length} instructions into individual transactions to fit 1232-byte packet limit...`
    );
    let lastSig = "";
    for (let idx = 0; idx < ixs.length; idx++) {
      console.log(
        `[INFO] Sending ix[${idx}/${ixs.length - 1}] prog=${ixs[idx].programId.toBase58()} dataBytes=${ixs[idx].data.length} keys=${ixs[idx].keys.length}`
      );
      lastSig = await sendSingleBatch(conn, payerKp, signers, [ixs[idx]], kitSigners);
    }
    return lastSig;
  }
}

async function configureVaultConfidentialAccount(params: {
  rpc: any;
  conn: Connection;
  payerKp: Keypair;
  payer: KeyPairSigner;
  mintAddress: Address;
  mintPubkey: PublicKey;
  vaultAtaKit: Address;
  vaultAtaPubkey: PublicKey;
  hushLinkPda: PublicKey;
  vaultKeys: Keys;
}) {
  const pdaSigner = makePdaAuthorityStub(params.hushLinkPda);
  const plan = await getCreateConfidentialTransferAccountInstructionPlan({
    rpc: params.rpc,
    payer: params.payer,
    owner: pdaSigner,
    mint: params.mintAddress,
    token: params.vaultAtaKit,
    elgamalKeypair: params.vaultKeys.elgamalKeypair,
    aesKey: params.vaultKeys.aesKey,
  } as any);

  const flat = flattenInstructions(plan);
  if (flat.length === 0) {
    throw new Error("getCreateConfidentialTransferAccountInstructionPlan returned no instructions");
  }

    const createAtaIx = flat.find((ix) => {
      const leg = kitIxToLegacy(ix);
      return leg.programId.toBase58() === ASSOCIATED_TOKEN_PROGRAM_ADDRESS;
    });
    if (createAtaIx) {
      await run(() =>
        sendLegacyIxs(params.conn, params.payerKp, [params.payerKp], [kitIxToLegacy(createAtaIx)])
      );
      await pause();
    }

    const reallocIx = new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: params.payerKp.publicKey, isSigner: true, isWritable: true },
        { pubkey: params.mintPubkey, isSigner: false, isWritable: false },
        { pubkey: params.hushLinkPda, isSigner: false, isWritable: false },
        { pubkey: params.vaultAtaPubkey, isSigner: false, isWritable: true },
        { pubkey: new PublicKey(TOKEN_2022_PROGRAM_ADDRESS), isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: ixDisc("reallocate_confidential_vault"),
    });

    console.log(
      flat.map((ix: any, idx: number) => ({
        idx,
        programAddress: ix.programAddress,
        dataLen: ix.data?.length ?? 0,
        head: Array.from((ix.data ?? []).slice(0, 6)),
        accounts: (ix.accounts ?? []).map((a: any) => a.address),
      }))
    );
    const finalIx =
      flat.find((ix) => ix.data?.[0] === 27 && ix.data?.[1] === 2) ??
      flat.find((ix) => ix.data?.[0] === 27) ??
      flat[flat.length - 1];
    const rawData = Uint8Array.from(finalIx.data ?? []);
    if (rawData.length === 47 && rawData[0] === 27 && rawData[1] === 2) {
        rawData[rawData.length - 1] = 1;
      }
    const remainingAccounts: AccountMeta[] = (finalIx.accounts ?? [])
      .slice(2)
      .filter((a: any) => new PublicKey(a.address).toBase58() !== params.hushLinkPda.toBase58())
      .map((a: any) => ({
        pubkey: new PublicKey(a.address),
        isSigner: false,
        isWritable: Boolean(a.role === 1 || a.role === 3 || a.isWritable),
      }));

    const cfgIx = new TransactionInstruction({
      programId: PROGRAM_ID,
      keys: [
        { pubkey: params.payerKp.publicKey, isSigner: true, isWritable: true },
        { pubkey: params.mintPubkey, isSigner: false, isWritable: false },
        { pubkey: params.hushLinkPda, isSigner: false, isWritable: false },
        { pubkey: params.vaultAtaPubkey, isSigner: false, isWritable: true },
        { pubkey: new PublicKey(TOKEN_2022_PROGRAM_ADDRESS), isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ...remainingAccounts,
      ],
      data: Buffer.concat([ixDisc("configure_confidential_vault"), encodeVecBytes(rawData)]),
    });

    return run(() =>
      sendLegacyIxs(params.conn, params.payerKp, [params.payerKp], (() => {
          const proofIxKit = flat.find(
            (ix: any) =>
              ix.programAddress === "ZkE1Gama1Proof11111111111111111111111111111"
          );
          const out: TransactionInstruction[] = [reallocIx, cfgIx];
          if (proofIxKit) {
            out.push(
              new TransactionInstruction({
                programId: new PublicKey(proofIxKit.programAddress),
                keys: (proofIxKit.accounts ?? []).map((a: any) => ({
                  pubkey: new PublicKey(a.address),
                  isSigner: Boolean(a.role === 2 || a.role === 3 || a.isSigner),
                  isWritable: Boolean(a.role === 1 || a.role === 3 || a.isWritable),
                })),
                data: Buffer.from(proofIxKit.data ?? []),
              })
            );
          }
          return out;
        })())
    );
}

async function applyVaultPendingBalance(params: {
  rpc: any;
  conn: Connection;
  payerKp: Keypair;
  mintPubkey: PublicKey;
  vaultAtaKit: Address;
  vaultAtaPubkey: PublicKey;
  hushLinkPda: PublicKey;
  vaultKeys: Keys;
}) {
  const acct = await fetchToken(params.rpc, params.vaultAtaKit);
  const pdaSigner = makePdaAuthorityStub(params.hushLinkPda);
  const kitIx = getApplyConfidentialPendingBalanceInstructionFromToken({
    token: params.vaultAtaKit,
    tokenAccount: acct.data,
    authority: pdaSigner,
    elgamalSecretKey: params.vaultKeys.elgamalSecretKey,
    aesKey: params.vaultKeys.aesKey,
  }) as any;

  const rawData = Uint8Array.from(kitIx.data ?? []);
  const remainingAccounts: AccountMeta[] = (kitIx.accounts ?? [])
    .slice(2)
    .map((a: any) => ({
      pubkey: new PublicKey(a.address),
      isSigner: false,
      isWritable: Boolean(a.role === 1 || a.role === 3 || a.isWritable),
    }));

  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: params.payerKp.publicKey, isSigner: true, isWritable: true },
      { pubkey: params.mintPubkey, isSigner: false, isWritable: false },
      { pubkey: params.hushLinkPda, isSigner: false, isWritable: false },
      { pubkey: params.vaultAtaPubkey, isSigner: false, isWritable: true },
      { pubkey: new PublicKey(TOKEN_2022_PROGRAM_ADDRESS), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ...remainingAccounts,
    ],
    data: Buffer.concat([ixDisc("apply_vault_pending_balance"), encodeVecBytes(rawData)]),
  });

  return run(() => sendLegacyIxs(params.conn, params.payerKp, [params.payerKp], [ix]));
}

async function buildCpiTransferPayload(params: {
  rpc: any;
  conn: Connection;
  payerKp: Keypair;
  payer: KeyPairSigner;
  authoritySigner: KeyPairSigner;
  authorityKp?: Keypair;
  pdaAuthorityToClear?: PublicKey;
  mintAddress: Address;
  sourceToken: Address;
  destinationToken: Address;
  amount: bigint;
  sourceKeys: Keys;
  aesKey: AeKey;
}) {
  const srcAcct = await fetchToken(params.rpc, params.sourceToken);
  const dstAcct = await fetchToken(params.rpc, params.destinationToken);
  const plan = await getConfidentialTransferInstructionPlan({
    rpc: params.rpc,
    payer: params.payer,
    authority: params.authoritySigner,
    mint: params.mintAddress,
    sourceToken: params.sourceToken,
    sourceTokenAccount: srcAcct.data,
    destinationToken: params.destinationToken,
    destinationTokenAccount: dstAcct.data,
    amount: params.amount,
    sourceElgamalKeypair: params.sourceKeys.elgamalKeypair,
    aesKey: params.aesKey,
  });

  const flat = flattenInstructions(plan);
    console.log(
      flat.map((ix: any, idx: number) => ({
        idx,
        programAddress: ix.programAddress,
        dataLen: ix.data?.length ?? 0,
        head: Array.from((ix.data ?? []).slice(0, 4)),
        signers: (ix.accounts ?? [])
          .filter((a: any) => a.role === 2 || a.role === 3 || a.isSigner)
          .map((a: any) => a.address),
      }))
    );
  if (flat.length === 0) {
    throw new Error("getConfidentialTransferInstructionPlan returned no instructions");
  }

  // Exclude ConfidentialTransferInstruction::Transfer (CPI PDA-signed) and trailing close ixs
  const transferIdx = flat.findIndex((ix: any) => ix.programAddress === TOKEN_2022_PROGRAM_ADDRESS && ix.data?.[0] === 27);
  const prepSlice = transferIdx >= 0 ? flat.slice(0, transferIdx) : flat.slice(0, -1);
  const prepIxs = prepSlice.map((ix) => {
    const leg = kitIxToLegacy(ix);
    if (params.pdaAuthorityToClear) {
      leg.keys = leg.keys.map((k) =>
        k.pubkey.equals(params.pdaAuthorityToClear!) ? { ...k, isSigner: false } : k
      );
    }
    return leg;
  });
  if (prepIxs.length > 0) {
    const kitSigners = collectKitSigners(plan);
    await run(() =>
      sendLegacyIxs(
        params.conn,
        params.payerKp,
        params.authorityKp ? [params.authorityKp] : [],
        prepIxs,
        kitSigners
      )
    );
    await pause();
  }

  const transferIx = transferIdx >= 0 ? flat[transferIdx] : flat[flat.length - 1];
  const rawData = Uint8Array.from(transferIx.data ?? []);
  const encodedPayload = encodeVecBytes(rawData);

  const ixAccounts = transferIx.accounts ?? [];
  if (ixAccounts.length < 7) {
    throw new Error(
      `Expected split-proof Token-2022 transfer instruction with at least 7 accounts, got ${ixAccounts.length}`
    );
  }
  const remainingAccounts: AccountMeta[] = ixAccounts
    .slice(3, -1)
    .map((a: any) => ({
      pubkey: new PublicKey(a.address),
      isSigner: false,
      isWritable: Boolean(a.role === 1 || a.role === 3 || a.isWritable),
    }));
  if (remainingAccounts.length !== 3) {
    throw new Error(
      `Expected 3 proof context accounts in remainingAccounts, got ${remainingAccounts.length}`
    );
  }

  return {
    prepCount: prepIxs.length,
    rawDataLen: rawData.length,
    encodedPayload,
    remainingAccounts,
  };
}

function collectKitSigners(node: any, out: any[] = [], seen = new Set<any>()): any[] {
  if (!node || typeof node !== "object" || seen.has(node)) return out;
  seen.add(node);
  if (typeof node.address === "string" && typeof node.signTransactions === "function") {
    out.push(node);
  }
  if (Array.isArray(node)) {
    for (const item of node) collectKitSigners(item, out, seen);
    return out;
  }
  for (const val of Object.values(node)) {
    if (val && typeof val === "object") {
      collectKitSigners(val, out, seen);
    }
  }
  return out;
}

async function sendConfidentialTransferDirect(params: {
  rpc: any;
  conn: Connection;
  payerKp: Keypair;
  payer: KeyPairSigner;
  authoritySigner: KeyPairSigner;
  authorityKp?: Keypair;
  mintAddress: Address;
  sourceToken: Address;
  destinationToken: Address;
  amount: bigint;
  sourceKeys: Keys;
  aesKey: AeKey;
}) {
  const srcAcct = await fetchToken(params.rpc, params.sourceToken);
  const dstAcct = await fetchToken(params.rpc, params.destinationToken);
  const plan = await getConfidentialTransferInstructionPlan({
    rpc: params.rpc,
    payer: params.payer,
    authority: params.authoritySigner,
    mint: params.mintAddress,
    sourceToken: params.sourceToken,
    sourceTokenAccount: srcAcct.data,
    destinationToken: params.destinationToken,
    destinationTokenAccount: dstAcct.data,
    amount: params.amount,
    sourceElgamalKeypair: params.sourceKeys.elgamalKeypair,
    aesKey: params.aesKey,
  });

  const kitSigners = collectKitSigners(plan);
  console.log(
    kitSigners.map((s: any) => ({ addr: s.address, hasKeyPair: Boolean(s.keyPair) }))
  );
  const flat = flattenInstructions(plan).map(kitIxToLegacy);
  if (flat.length === 0) {
    throw new Error("getConfidentialTransferInstructionPlan returned no instructions");
  }
  const extraKps: Keypair[] = [];
  for (const ks of kitSigners) {
    if (ks?.keyPair?.privateKey) {
      const priv = ks.keyPair.privateKey instanceof Uint8Array
        ? ks.keyPair.privateKey
        : new Uint8Array(await crypto.subtle.exportKey("pkcs8", ks.keyPair.privateKey).catch(() => []));
      if (priv.length === 32 && ks?.keyPair?.publicKey) {
        const pub = ks.keyPair.publicKey instanceof Uint8Array
          ? ks.keyPair.publicKey
          : new Uint8Array(await crypto.subtle.exportKey("raw", ks.keyPair.publicKey).catch(() => []));
        if (pub.length === 32) {
          extraKps.push(Keypair.fromSecretKey(Buffer.concat([Buffer.from(priv), Buffer.from(pub)])));
        }
      }
    }
  }
  const signers = params.authorityKp
    ? [params.payerKp, params.authorityKp, ...extraKps]
    : [params.payerKp, ...extraKps];
  return run(() => sendLegacyIxs(params.conn, params.payerKp, signers, flat, kitSigners));
}

async function main() {
  const secretBytes = new Uint8Array(JSON.parse(readFileSync(KEYPAIR_PATH, "utf8")));
  const payerKp = Keypair.fromSecretKey(secretBytes);
  const conn = new Connection(RPC_URL, "confirmed");

  if (isLocal) {
    const bal = await conn.getBalance(payerKp.publicKey, "confirmed");
    if (bal < 2_000_000_000) {
      const airdropSig = await conn.requestAirdrop(payerKp.publicKey, 10_000_000_000);
      await conn.confirmTransaction(airdropSig, "confirmed");
    }
  }

  const client = await createClient()
    .use(signerFromFile(KEYPAIR_PATH))
    .use(solanaRpc({ rpcUrl: RPC_URL }));
  const payer = client.payer;

  console.log("[0] Anchor Confidential CPI Demo");
  console.log("    Cluster:", isLocal ? "localnet" : "remote");
  console.log("    RPC:", RPC_URL);
  console.log("    Program:", PROGRAM_ID.toBase58());
  console.log("    Maker/Payer:", payerKp.publicKey.toBase58());

  const decimals = 2;
  const [
    claimClaimKp,
    claimRecallKp,
    recipientKp,
    auditorSigner,
    vaultClaimOwnerSigner,
    vaultRecallOwnerSigner,
  ] = [
    Keypair.generate(),
    Keypair.generate(),
    Keypair.generate(),
    await generateKeyPairSigner(),
    await generateKeyPairSigner(),
    await generateKeyPairSigner(),
  ];
  const recipientSigner = await createKeyPairSignerFromBytes(recipientKp.secretKey);
  const audKeys = await deriveConfidentialKeys({ signer: auditorSigner });

  const mintKp = Keypair.generate();
  const mintSigner = await createKeyPairSignerFromBytes(mintKp.secretKey);
  const ext = [
    extension("ConfidentialTransferMint", {
      authority: some(payer.address),
      autoApproveNewAccounts: true,
      auditorElgamalPubkey: some(audKeys.elgamalKeypair.elgamalPubkey),
    }),
  ];
  const space = BigInt(getMintSize(ext));
  const rent = await client.rpc.getMinimumBalanceForRentExemption(space).send();

  const mintSig = await run(() =>
    sendLegacyIxs(
      conn,
      payerKp,
      [mintKp],
      [
        kitIxToLegacy(
          getCreateAccountInstruction({
            payer,
            newAccount: mintSigner,
            lamports: rent,
            space,
            programAddress: TOKEN_2022_PROGRAM_ADDRESS,
          }) as any
        ),
        kitIxToLegacy(
          getInitializeConfidentialTransferMintInstruction({
            mint: mintSigner.address,
            authority: some(payer.address),
            autoApproveNewAccounts: true,
            auditorElgamalPubkey: some(audKeys.elgamalKeypair.elgamalPubkey),
          }) as any
        ),
        kitIxToLegacy(
          getInitializeMintInstruction({
            mint: mintSigner.address,
            decimals,
            mintAuthority: payer.address,
            freezeAuthority: none(),
          }) as any
        ),
      ]
    )
  );
  console.log("[1] Created Confidential Mint:", mintKp.publicKey.toBase58(), "tx:", mintSig);
  await pause();

  const [mKeys, rKeys, vaultClaimKeys, vaultRecallKeys] = await Promise.all([
    deriveKeys(payer),
    deriveKeys(recipientSigner),
    deriveKeys(vaultClaimOwnerSigner),
    deriveKeys(vaultRecallOwnerSigner),
  ]);
  const [linkClaimPda] = deriveHushLinkPda(claimClaimKp.publicKey);
  const [linkRecallPda] = deriveHushLinkPda(claimRecallKp.publicKey);

  const makerAta = deriveAta(mintKp.publicKey, payerKp.publicKey);
  const vaultClaimAta = deriveAta(mintKp.publicKey, linkClaimPda);
  const vaultRecallAta = deriveAta(mintKp.publicKey, linkRecallPda);
  const recipientAta = deriveAta(mintKp.publicKey, recipientKp.publicKey);

  const [makerAtaKit] = await findAssociatedTokenPda({
    mint: mintSigner.address,
    owner: payer.address,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
  });
  const [recipientAtaKit] = await findAssociatedTokenPda({
    mint: mintSigner.address,
    owner: recipientSigner.address,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
  });
  const [vaultClaimAtaKit] = await findAssociatedTokenPda({
    mint: mintSigner.address,
    owner: address(linkClaimPda.toBase58()),
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
  });
  const [vaultRecallAtaKit] = await findAssociatedTokenPda({
    mint: mintSigner.address,
    owner: address(linkRecallPda.toBase58()),
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
  });

  for (const [label, ownerSigner, ownerKp, keys] of [
    ["Maker", payer, payerKp, mKeys],
    ["Recipient", recipientSigner, recipientKp, rKeys],
  ] as const) {
    const plan = await getCreateConfidentialTransferAccountInstructionPlan({
      rpc: client.rpc,
      payer,
      owner: ownerSigner,
      mint: mintSigner.address,
      elgamalKeypair: keys.elgamalKeypair,
      aesKey: keys.aesKey,
    });
    const flat = flattenInstructions(plan).map(kitIxToLegacy);
    await run(() => sendLegacyIxs(conn, payerKp, [payerKp, ownerKp], flat));
    console.log("[2] Configured confidential ATA:", label);
    await pause();
  }

  await run(() =>
    sendLegacyIxs(
      conn,
      payerKp,
      [payerKp],
      [
        kitIxToLegacy(
          getMintToInstruction({
            mint: mintSigner.address,
            token: makerAtaKit,
            mintAuthority: payer,
            amount: 5_000_000n,
          }) as any
        ),
        kitIxToLegacy(
          getConfidentialDepositInstruction({
            token: makerAtaKit,
            mint: mintSigner.address,
            amount: 5_000_000n,
            decimals,
            authority: payer,
          }) as any
        ),
      ]
    )
  );
  await pause();

  const makerAcctAfterDeposit = await fetchToken(client.rpc, makerAtaKit);
  await run(() =>
    sendLegacyIxs(
      conn,
      payerKp,
      [payerKp],
      [
        kitIxToLegacy(
          getApplyConfidentialPendingBalanceInstructionFromToken({
            token: makerAtaKit,
            tokenAccount: makerAcctAfterDeposit.data,
            authority: payer,
            elgamalSecretKey: mKeys.elgamalSecretKey,
            aesKey: mKeys.aesKey,
          }) as any
        ),
      ]
    )
  );
  console.log("[3] Maker confidential balance ready:");
  await logBal("Maker", client.rpc, makerAtaKit, mKeys);
  await pause();

  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  const claimAmount = 1_500_000n;
  const recallAmount = 1_000_000n;

  const createClaimIx = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: payerKp.publicKey, isSigner: true, isWritable: true },
      { pubkey: mintKp.publicKey, isSigner: false, isWritable: false },
      { pubkey: makerAta, isSigner: false, isWritable: true },
      { pubkey: linkClaimPda, isSigner: false, isWritable: true },
      { pubkey: vaultClaimAta, isSigner: false, isWritable: true },
      { pubkey: new PublicKey(TOKEN_2022_PROGRAM_ADDRESS), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ADDRESS), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      ixDisc("create_confidential_link"),
      claimClaimKp.publicKey.toBuffer(),
      encodeU64LE(claimAmount),
      encodeI64LE(nowSec + 3600n),
    ]),
  });

  const createRecallIx = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: payerKp.publicKey, isSigner: true, isWritable: true },
      { pubkey: mintKp.publicKey, isSigner: false, isWritable: false },
      { pubkey: makerAta, isSigner: false, isWritable: true },
      { pubkey: linkRecallPda, isSigner: false, isWritable: true },
      { pubkey: vaultRecallAta, isSigner: false, isWritable: true },
      { pubkey: new PublicKey(TOKEN_2022_PROGRAM_ADDRESS), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ADDRESS), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([
      ixDisc("create_confidential_link"),
      claimRecallKp.publicKey.toBuffer(),
      encodeU64LE(recallAmount),
      encodeI64LE(nowSec + 3600n),
    ]),
  });

  const createSig = await run(() =>
    sendLegacyIxs(conn, payerKp, [payerKp], [createClaimIx, createRecallIx])
  );
  console.log("[4] Created confidential link PDAs:");
  console.log("    Claim Link PDA:", linkClaimPda.toBase58(), "vault:", vaultClaimAta.toBase58());
  console.log("    Recall Link PDA:", linkRecallPda.toBase58(), "vault:", vaultRecallAta.toBase58());
  console.log("    tx:", createSig);
  await pause();

  const cfgClaimSig = await configureVaultConfidentialAccount({
    rpc: client.rpc,
    conn,
    payerKp,
    payer,
    mintAddress: mintSigner.address,
    mintPubkey: mintKp.publicKey,
    vaultAtaKit: vaultClaimAtaKit,
    vaultAtaPubkey: vaultClaimAta,
    hushLinkPda: linkClaimPda,
    vaultKeys: vaultClaimKeys,
  });
  await pause();

  const cfgRecallSig = await configureVaultConfidentialAccount({
    rpc: client.rpc,
    conn,
    payerKp,
    payer,
    mintAddress: mintSigner.address,
    mintPubkey: mintKp.publicKey,
    vaultAtaKit: vaultRecallAtaKit,
    vaultAtaPubkey: vaultRecallAta,
    hushLinkPda: linkRecallPda,
    vaultKeys: vaultRecallKeys,
  });
  console.log("[5] Configured vault confidential accounts:", { cfgClaimSig, cfgRecallSig });
  await pause();

  await sendConfidentialTransferDirect({
    rpc: client.rpc,
    conn,
    payerKp,
    payer,
    authoritySigner: payer,
    mintAddress: mintSigner.address,
    sourceToken: makerAtaKit,
    destinationToken: vaultClaimAtaKit,
    amount: claimAmount,
    sourceKeys: mKeys,
    aesKey: mKeys.aesKey,
  });
  await pause();

  await sendConfidentialTransferDirect({
    rpc: client.rpc,
    conn,
    payerKp,
    payer,
    authoritySigner: payer,
    mintAddress: mintSigner.address,
    sourceToken: makerAtaKit,
    destinationToken: vaultRecallAtaKit,
    amount: recallAmount,
    sourceKeys: mKeys,
    aesKey: mKeys.aesKey,
  });
  await pause();

  const applyClaimSig = await applyVaultPendingBalance({
    rpc: client.rpc,
    conn,
    payerKp,
    mintPubkey: mintKp.publicKey,
    vaultAtaKit: vaultClaimAtaKit,
    vaultAtaPubkey: vaultClaimAta,
    hushLinkPda: linkClaimPda,
    vaultKeys: vaultClaimKeys,
  });
  await pause();

  const applyRecallSig = await applyVaultPendingBalance({
    rpc: client.rpc,
    conn,
    payerKp,
    mintPubkey: mintKp.publicKey,
    vaultAtaKit: vaultRecallAtaKit,
    vaultAtaPubkey: vaultRecallAta,
    hushLinkPda: linkRecallPda,
    vaultKeys: vaultRecallKeys,
  });
  console.log("[6] Funded & applied pending balance on vaults:", { applyClaimSig, applyRecallSig });
  await logBal("Vault Claim", client.rpc, vaultClaimAtaKit, vaultClaimKeys);
  await logBal("Vault Recall", client.rpc, vaultRecallAtaKit, vaultRecallKeys);
  await pause();

  const claimPayload = await buildCpiTransferPayload({
    rpc: client.rpc,
    conn,
    payerKp,
    payer,
    authoritySigner: makePdaAuthorityStub(linkClaimPda),
    pdaAuthorityToClear: linkClaimPda,
    mintAddress: mintSigner.address,
    sourceToken: vaultClaimAtaKit,
    destinationToken: recipientAtaKit,
    amount: claimAmount,
    sourceKeys: vaultClaimKeys,
    aesKey: vaultClaimKeys.aesKey,
  });
  console.log("[7] Prepared claim_confidential_link CPI payload from vault:", {
    prepInstructions: claimPayload.prepCount,
    rawDataBytes: claimPayload.rawDataLen,
    borshVecBytes: claimPayload.encodedPayload.length,
    remainingProofAccounts: claimPayload.remainingAccounts.length,
  });

  const recallPayload = await buildCpiTransferPayload({
    rpc: client.rpc,
    conn,
    payerKp,
    payer,
    authoritySigner: makePdaAuthorityStub(linkRecallPda),
    pdaAuthorityToClear: linkRecallPda,
    mintAddress: mintSigner.address,
    sourceToken: vaultRecallAtaKit,
    destinationToken: makerAtaKit,
    amount: recallAmount,
    sourceKeys: vaultRecallKeys,
    aesKey: vaultRecallKeys.aesKey,
  });
  console.log("[8] Prepared cancel_confidential_link CPI payload from vault:", {
    prepInstructions: recallPayload.prepCount,
    rawDataBytes: recallPayload.rawDataLen,
    borshVecBytes: recallPayload.encodedPayload.length,
    remainingProofAccounts: recallPayload.remainingAccounts.length,
  });

  const claimIx = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: payerKp.publicKey, isSigner: true, isWritable: true },
      { pubkey: claimClaimKp.publicKey, isSigner: true, isWritable: false },
      { pubkey: payerKp.publicKey, isSigner: false, isWritable: true },
      { pubkey: recipientKp.publicKey, isSigner: false, isWritable: false },
      { pubkey: mintKp.publicKey, isSigner: false, isWritable: false },
      { pubkey: linkClaimPda, isSigner: false, isWritable: true },
      { pubkey: vaultClaimAta, isSigner: false, isWritable: true },
      { pubkey: recipientAta, isSigner: false, isWritable: true },
      { pubkey: new PublicKey(TOKEN_2022_PROGRAM_ADDRESS), isSigner: false, isWritable: false },
      ...claimPayload.remainingAccounts,
    ],
    data: Buffer.concat([ixDisc("claim_confidential_link"), claimPayload.encodedPayload]),
  });

  const cancelIx = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: payerKp.publicKey, isSigner: true, isWritable: false },
      { pubkey: payerKp.publicKey, isSigner: false, isWritable: true },
      { pubkey: mintKp.publicKey, isSigner: false, isWritable: false },
      { pubkey: makerAta, isSigner: false, isWritable: true },
      { pubkey: linkRecallPda, isSigner: false, isWritable: true },
      { pubkey: vaultRecallAta, isSigner: false, isWritable: true },
      { pubkey: new PublicKey(TOKEN_2022_PROGRAM_ADDRESS), isSigner: false, isWritable: false },
      ...recallPayload.remainingAccounts,
    ],
    data: Buffer.concat([ixDisc("cancel_confidential_link"), recallPayload.encodedPayload]),
  });

  const claimSig = await run(() =>
    sendLegacyIxs(conn, payerKp, [payerKp, claimClaimKp], [claimIx])
  );
  console.log("[9] Sent claim_confidential_link tx:", claimSig);
  await pause();

  const recipientAcctAfterClaim = await fetchToken(client.rpc, recipientAtaKit);
  const applyRecipientClaimSig = await run(() =>
    sendLegacyIxs(
      conn,
      payerKp,
      [payerKp, recipientKp],
      [
        kitIxToLegacy(
          getApplyConfidentialPendingBalanceInstructionFromToken({
            token: recipientAtaKit,
            tokenAccount: recipientAcctAfterClaim.data,
            authority: recipientSigner,
            elgamalSecretKey: rKeys.elgamalSecretKey,
            aesKey: rKeys.aesKey,
          }) as any
        ),
      ]
    )
  );
  console.log("[9b] Applied pending balance on Recipient ATA:", applyRecipientClaimSig);
  await pause();

  const cancelSig = await run(() =>
    sendLegacyIxs(conn, payerKp, [payerKp], [cancelIx])
  );
  console.log("[10] Sent cancel_confidential_link tx:", cancelSig);
  await pause();

  const makerAcctAfterCancel = await fetchToken(client.rpc, makerAtaKit);
  const applyMakerRecallSig = await run(() =>
    sendLegacyIxs(
      conn,
      payerKp,
      [payerKp],
      [
        kitIxToLegacy(
          getApplyConfidentialPendingBalanceInstructionFromToken({
            token: makerAtaKit,
            tokenAccount: makerAcctAfterCancel.data,
            authority: payer,
            elgamalSecretKey: mKeys.elgamalSecretKey,
            aesKey: mKeys.aesKey,
          }) as any
        ),
      ]
    )
  );
  console.log("[10b] Applied pending balance on Maker ATA after recall:", applyMakerRecallSig);
  await pause();

  console.log("[11] Post-claim & post-cancel balances:");
  await logBal("Maker Final", client.rpc, makerAtaKit, mKeys);
  await logBal("Recipient Final", client.rpc, recipientAtaKit, rKeys);
  await logBal("Vault Claim Post-Close", client.rpc, vaultClaimAtaKit, vaultClaimKeys);
  await logBal("Vault Recall Post-Close", client.rpc, vaultRecallAtaKit, vaultRecallKeys);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
