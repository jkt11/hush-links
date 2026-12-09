export type SolanaCluster = "devnet" | "mainnet-beta";

export function getClusterLabel(): SolanaCluster {
  const raw = process.env.NEXT_PUBLIC_SOLANA_CLUSTER?.trim().toLowerCase();
  if (!raw) {
    return "devnet";
  }
  if (raw === "devnet" || raw === "mainnet-beta") {
    return raw;
  }
  throw new Error(
    `Unsupported NEXT_PUBLIC_SOLANA_CLUSTER value "${process.env.NEXT_PUBLIC_SOLANA_CLUSTER}". Expected "devnet" or "mainnet-beta".`
  );
}

export function getExplorerTxUrl(signature: string): string {
  const cluster = getClusterLabel();
  const suffix = cluster === "mainnet-beta" ? "" : `?cluster=${cluster}`;
  return `https://explorer.solana.com/tx/${signature}${suffix}`;
}

export function getExplorerAddressUrl(address: string): string {
  const cluster = getClusterLabel();
  const suffix = cluster === "mainnet-beta" ? "" : `?cluster=${cluster}`;
  return `https://explorer.solana.com/address/${address}${suffix}`;
}

import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import idl from "./idl/hush_links.json";

export const PROGRAM_ID = new PublicKey(
  process.env.NEXT_PUBLIC_HUSH_PROGRAM_ID || "TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak"
);

export const TREASURY_PUBKEY = new PublicKey(
  process.env.NEXT_PUBLIC_TREASURY_PUBKEY || "7h5NXsyuvGGYA43X64hddfAxhBFCrxmEgjxHGBpDE7hP"
);

export const MAINNET_USDC_MINT = new PublicKey(
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
);

export const DEVNET_USDC_MINT = new PublicKey(
  process.env.NEXT_PUBLIC_DEVNET_USDC_MINT || "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"
);

export const USDC_MINT = new PublicKey(
  process.env.NEXT_PUBLIC_USDC_MINT ||
    (getClusterLabel() === "mainnet-beta"
      ? MAINNET_USDC_MINT.toBase58()
      : DEVNET_USDC_MINT.toBase58())
);

export const RPC_URL =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";

export type AssetKind = "SOL" | "USDC";
export type LinkSecurityMode = "standard" | "two_channel";

export interface DecodedHushLink {
  pda: PublicKey;
  maker: PublicKey;
  claimPubkey: PublicKey;
  mint: PublicKey | null;
  asset: AssetKind;
  amount: bigint;
  expiresAt: number;
  bump: number;
  isConfidential?: boolean;
}

export interface LinkSigner {
  publicKey: PublicKey;
  signTransaction?: <T extends Transaction>(tx: T) => Promise<T>;
  sendTransaction?: (tx: Transaction, connection: Connection) => Promise<string>;
}

export interface CreateHushLinkInput {
  connection?: Connection;
  signer: LinkSigner;
  asset: AssetKind;
  amount: string | bigint;
  ttlSeconds?: number;
  mode?: LinkSecurityMode;
  mint?: PublicKey;
  baseUrl?: string;
}

export interface CreateHushLinkResult {
  claimUrl: string;
  linkPda: string;
  signature: string;
  mode: LinkSecurityMode;
  secretB?: string;
  expiresAt: number;
}

const INSTANT_WALLET_STORAGE_KEY = "hushsend_instant_wallet_v1";
const TWO_CHANNEL_PREFIX = "2c.";
const TWO_CHANNEL_SALT = new TextEncoder().encode("hush-links:v1:two-channel-salt");
const TWO_CHANNEL_INFO = new TextEncoder().encode("hush-links:v1:two-channel-ed25519");

export function zeroBytes(bytes: Uint8Array | null | undefined): void {
  if (!bytes) return;
  bytes.fill(0);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str: string): Uint8Array | null {
  const clean = str.trim().replace(/-/g, "+").replace(/_/g, "/");
  if (!clean || clean.length % 4 === 1) return null;
  const padded = clean.padEnd(clean.length + ((4 - (clean.length % 4)) % 4), "=");
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function generateTwoChannelSecrets(): {
  secretA: string;
  secretB: string;
} {
  const bufA = new Uint8Array(16);
  const bufB = new Uint8Array(16);
  crypto.getRandomValues(bufA);
  crypto.getRandomValues(bufB);
  const out = {
    secretA: toBase64Url(bufA),
    secretB: toBase64Url(bufB),
  };
  zeroBytes(bufA);
  zeroBytes(bufB);
  return out;
}

export function encodeTwoChannelFragment(secretA: string): string {
  return `${TWO_CHANNEL_PREFIX}${secretA.trim()}`;
}

export function parseTwoChannelFragment(fragment: string): {
  isTwoChannel: boolean;
  secretA: string;
} {
  const clean = fragment.replace(/^#/, "").trim();
  if (clean.startsWith(TWO_CHANNEL_PREFIX)) {
    return {
      isTwoChannel: true,
      secretA: clean.slice(TWO_CHANNEL_PREFIX.length).trim(),
    };
  }
  return { isTwoChannel: false, secretA: clean };
}

export async function deriveTwoChannelKeypair(
  secretA: string,
  secretB: string
): Promise<{ claimKeypair: Keypair; linkPda: PublicKey } | null> {
  const bytesA = fromBase64Url(secretA);
  const bytesB = fromBase64Url(secretB);
  if (!bytesA || bytesA.length < 16 || !bytesB || bytesB.length < 16) {
    zeroBytes(bytesA);
    zeroBytes(bytesB);
    return null;
  }

  const ikm = new Uint8Array(bytesA.length + bytesB.length);
  ikm.set(bytesA, 0);
  ikm.set(bytesB, bytesA.length);

  try {
    const baseKey = await crypto.subtle.importKey(
      "raw",
      ikm,
      "HKDF",
      false,
      ["deriveBits"]
    );
    const derivedBits = await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: TWO_CHANNEL_SALT,
        info: TWO_CHANNEL_INFO,
      },
      baseKey,
      256
    );
    const seed = new Uint8Array(derivedBits);
    const claimKeypair = Keypair.fromSeed(seed);
    const [linkPda] = deriveHushLinkPda(claimKeypair.publicKey);
    zeroBytes(seed);
    return { claimKeypair, linkPda };
  } catch {
    return null;
  } finally {
    zeroBytes(bytesA);
    zeroBytes(bytesB);
    zeroBytes(ikm);
  }
}

function getDiscriminator(ixName: string): Buffer {
  const entry = (idl as { instructions: Array<{ name: string; discriminator: number[] }> }).instructions.find(
    (ix) => ix.name === ixName
  );
  if (!entry) {
    throw new Error(`Missing discriminator for instruction: ${ixName}`);
  }
  return Buffer.from(entry.discriminator);
}

export function generateLinkSecret(): {
  secretBase58: string;
  claimKeypair: Keypair;
  linkPda: PublicKey;
} {
  const seed = new Uint8Array(32);
  crypto.getRandomValues(seed);
  const claimKeypair = Keypair.fromSeed(seed);
  const [linkPda] = deriveHushLinkPda(claimKeypair.publicKey);
  const secretBase58 = bs58.encode(seed);
  zeroBytes(seed);
  return {
    secretBase58,
    claimKeypair,
    linkPda,
  };
}

export function keypairFromFragmentSecret(secretBase58: string): Keypair | null {
  try {
    const raw = bs58.decode(secretBase58.trim());
    if (raw.length === 32) {
      const kp = Keypair.fromSeed(raw);
      zeroBytes(raw);
      return kp;
    }
    if (raw.length === 64) {
      const kp = Keypair.fromSecretKey(raw);
      zeroBytes(raw);
      return kp;
    }
    zeroBytes(raw);
    return null;
  } catch {
    return null;
  }
}

export function deriveHushLinkPda(claimPubkey: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("hush_link"), claimPubkey.toBuffer()],
    PROGRAM_ID
  );
}

export function calculateProtocolFee(amount: bigint, _asset: AssetKind): {
  fee: bigint;
  net: bigint;
} {
  const minFee = BigInt(50_000);
  const bpsFee = (amount * BigInt(30)) / BigInt(10_000);
  const fee = bpsFee > minFee ? bpsFee : minFee;
  const net = amount > fee ? amount - fee : BigInt(0);
  return { fee, net };
}

export function formatAssetAmount(raw: bigint, asset: AssetKind): string {
  const decimals = asset === "SOL" ? 9 : 6;
  const divisor = BigInt(10 ** decimals);
  const whole = raw / divisor;
  const frac = (raw % divisor).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

const MAX_U64 = BigInt("18446744073709551615");

export function parseAssetAmount(input: string, asset: AssetKind): bigint {
  const clean = input.trim();
  if (!/^(?:\d+)(?:\.\d+)?$/.test(clean)) {
    throw new Error(`Invalid ${asset} amount format: "${input}"`);
  }
  const decimals = asset === "SOL" ? 9 : 6;
  const parts = clean.split(".");
  if (parts.length > 2) {
    throw new Error(`Invalid ${asset} decimal format: "${input}"`);
  }
  const wholePart = parts[0];
  const fracPart = parts[1] ?? "";
  if (fracPart.length > decimals) {
    throw new Error(
      `${asset} supports at most ${decimals} decimal places (got ${fracPart.length} in "${input}")`
    );
  }
  const scale = BigInt(10) ** BigInt(decimals);
  const paddedFrac = fracPart.padEnd(decimals, "0");
  const raw = BigInt(wholePart) * scale + BigInt(paddedFrac || "0");
  if (raw <= BigInt(0) || raw > MAX_U64) {
    throw new Error(`${asset} amount out of valid range: "${input}"`);
  }
  return raw;
}

export async function fetchHushLink(
  connection: Connection,
  pda: PublicKey
): Promise<DecodedHushLink | null> {
  const info = await connection.getAccountInfo(pda, "confirmed");
  if (!info || !info.owner.equals(PROGRAM_ID) || info.data.length < 115) {
    return null;
  }

  const data = info.data;
  let offset = 8;

  const maker = new PublicKey(data.subarray(offset, offset + 32));
  offset += 32;

  const claimPubkey = new PublicKey(data.subarray(offset, offset + 32));
  offset += 32;

  const hasMint = data[offset] === 1;
  offset += 1;
  let mint: PublicKey | null = null;
  if (hasMint) {
    mint = new PublicKey(data.subarray(offset, offset + 32));
    offset += 32;
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const amount = view.getBigUint64(offset, true);
  offset += 8;

  const expiresAt = Number(view.getBigInt64(offset, true));
  offset += 8;

  const bump = data[offset];
  offset += 1;
  const isConfidential = offset < data.length ? data[offset] === 1 : false;

  return {
    pda,
    maker,
    claimPubkey,
    mint,
    asset: mint ? "USDC" : "SOL",
    amount,
    expiresAt,
    bump,
    isConfidential,
  };
}

function encodeOptionBytes32(val: Uint8Array | null): Buffer {
  if (!val) return Buffer.from([0]);
  return Buffer.concat([Buffer.from([1]), Buffer.from(val)]);
}

function encodeOptionString(val: string | null): Buffer {
  if (!val || !val.trim()) return Buffer.from([0]);
  const bytes = Buffer.from(val.trim(), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(bytes.length, 0);
  return Buffer.concat([Buffer.from([1]), len, bytes]);
}

function encodeOptionU64(val: bigint | null | undefined): Buffer {
  if (val === null || val === undefined || val <= BigInt(0)) {
    return Buffer.from([0]);
  }
  const buf = Buffer.alloc(9);
  buf[0] = 1;
  buf.writeBigUInt64LE(val, 1);
  return buf;
}

export function buildCreateSolLinkIx(params: {
  maker: PublicKey;
  claimPubkey: PublicKey;
  amount: bigint;
  expiresAt: number;
}): TransactionInstruction {
  const [hushLink] = deriveHushLinkPda(params.claimPubkey);
  const disc = getDiscriminator("create_sol_link");
  const args = Buffer.alloc(32 + 8 + 8);
  params.claimPubkey.toBuffer().copy(args, 0);
  const view = new DataView(args.buffer, args.byteOffset, args.byteLength);
  view.setBigUint64(32, params.amount, true);
  view.setBigInt64(40, BigInt(params.expiresAt), true);

  const data = Buffer.concat([disc, args]);

  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: params.maker, isSigner: true, isWritable: true },
      { pubkey: hushLink, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildClaimSolLinkIx(params: {
  feePayer: PublicKey;
  claimAuthority: PublicKey;
  maker: PublicKey;
  recipient: PublicKey;
}): TransactionInstruction {
  const [hushLink] = deriveHushLinkPda(params.claimAuthority);
  const disc = getDiscriminator("claim_sol_link");
  const data = disc;

  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: params.feePayer, isSigner: true, isWritable: true },
      { pubkey: params.claimAuthority, isSigner: true, isWritable: false },
      { pubkey: params.maker, isSigner: false, isWritable: true },
      { pubkey: params.recipient, isSigner: false, isWritable: true },
      { pubkey: TREASURY_PUBKEY, isSigner: false, isWritable: true },
      { pubkey: hushLink, isSigner: false, isWritable: true },
    ],
    data,
  });
}

export function buildCancelSolLinkIx(params: {
  caller: PublicKey;
  maker: PublicKey;
  claimPubkey: PublicKey;
}): TransactionInstruction {
  const [hushLink] = deriveHushLinkPda(params.claimPubkey);
  const data = getDiscriminator("cancel_sol_link");

  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: params.caller, isSigner: true, isWritable: false },
      { pubkey: params.maker, isSigner: false, isWritable: true },
      { pubkey: hushLink, isSigner: false, isWritable: true },
    ],
    data,
  });
}

export function buildCreateSplLinkIx(params: {
  maker: PublicKey;
  claimPubkey: PublicKey;
  mint?: PublicKey;
  amount: bigint;
  expiresAt: number;
}): TransactionInstruction {
  const mint = params.mint || USDC_MINT;
  const [hushLink] = deriveHushLinkPda(params.claimPubkey);
  const makerAta = getAssociatedTokenAddressSync(mint, params.maker);
  const vaultAta = getAssociatedTokenAddressSync(mint, hushLink, true);

  const disc = getDiscriminator("create_spl_link");
  const args = Buffer.alloc(32 + 8 + 8);
  params.claimPubkey.toBuffer().copy(args, 0);
  const view = new DataView(args.buffer, args.byteOffset, args.byteLength);
  view.setBigUint64(32, params.amount, true);
  view.setBigInt64(40, BigInt(params.expiresAt), true);

  const data = Buffer.concat([disc, args]);

  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: params.maker, isSigner: true, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: makerAta, isSigner: false, isWritable: true },
      { pubkey: hushLink, isSigner: false, isWritable: true },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export function buildClaimSplLinkIx(params: {
  feePayer: PublicKey;
  claimAuthority: PublicKey;
  maker: PublicKey;
  recipient: PublicKey;
  mint?: PublicKey;
  relayerFee?: bigint | null;
}): TransactionInstruction {
  const mint = params.mint || USDC_MINT;
  const [hushLink] = deriveHushLinkPda(params.claimAuthority);
  const vaultAta = getAssociatedTokenAddressSync(mint, hushLink, true);
  const recipientAta = getAssociatedTokenAddressSync(mint, params.recipient, true);
  const treasuryAta = getAssociatedTokenAddressSync(mint, TREASURY_PUBKEY, true);

  const hasRelayerFee =
    params.relayerFee !== null &&
    params.relayerFee !== undefined &&
    params.relayerFee > BigInt(0);

  const relayerAta = hasRelayerFee
    ? getAssociatedTokenAddressSync(mint, params.feePayer, true)
    : PROGRAM_ID;

  const disc = getDiscriminator("claim_spl_link");
  const data = Buffer.concat([
    disc,
    encodeOptionU64(params.relayerFee),
  ]);

  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: params.feePayer, isSigner: true, isWritable: true },
      { pubkey: params.claimAuthority, isSigner: true, isWritable: false },
      { pubkey: params.maker, isSigner: false, isWritable: true },
      { pubkey: params.recipient, isSigner: false, isWritable: false },
      { pubkey: TREASURY_PUBKEY, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: hushLink, isSigner: false, isWritable: true },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
      { pubkey: recipientAta, isSigner: false, isWritable: true },
      { pubkey: treasuryAta, isSigner: false, isWritable: true },
      { pubkey: relayerAta, isSigner: false, isWritable: hasRelayerFee },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export const TOKEN_2022_PROGRAM_ID = new PublicKey(
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
);

function encodeBorshBytes(data: Uint8Array): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(data.length, 0);
  return Buffer.concat([lenBuf, Buffer.from(data)]);
}

export function buildClaimConfidentialLinkIx(params: {
  feePayer: PublicKey;
  claimAuthority: PublicKey;
  maker: PublicKey;
  recipient: PublicKey;
  mint: PublicKey;
  confidentialTransferIxData: Uint8Array;
  proofContextAccounts: [PublicKey, PublicKey, PublicKey];
  tokenProgramId?: PublicKey;
}): TransactionInstruction {
  if (params.confidentialTransferIxData.length === 0) {
    throw new Error("confidentialTransferIxData must not be empty");
  }
  if (params.proofContextAccounts.length !== 3) {
    throw new Error(
      `Expected exactly 3 proof context accounts, got ${params.proofContextAccounts.length}`
    );
  }

  const tokenProgramId = params.tokenProgramId ?? TOKEN_2022_PROGRAM_ID;
  const [hushLink] = deriveHushLinkPda(params.claimAuthority);
  const vaultAta = getAssociatedTokenAddressSync(params.mint, hushLink, true, tokenProgramId);
  const recipientAta = getAssociatedTokenAddressSync(
    params.mint,
    params.recipient,
    true,
    tokenProgramId
  );

  const disc = getDiscriminator("claim_confidential_link");
  const data = Buffer.concat([
    disc,
    encodeBorshBytes(params.confidentialTransferIxData),
  ]);

  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: params.feePayer, isSigner: true, isWritable: true },
      { pubkey: params.claimAuthority, isSigner: true, isWritable: false },
      { pubkey: params.maker, isSigner: false, isWritable: true },
      { pubkey: params.recipient, isSigner: false, isWritable: false },
      { pubkey: params.mint, isSigner: false, isWritable: false },
      { pubkey: hushLink, isSigner: false, isWritable: true },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
      { pubkey: recipientAta, isSigner: false, isWritable: true },
      { pubkey: tokenProgramId, isSigner: false, isWritable: false },
      ...params.proofContextAccounts.map((pubkey) => ({
        pubkey,
        isSigner: false,
        isWritable: true,
      })),
    ],
    data,
  });
}

export function buildCancelConfidentialLinkIx(params: {
  caller: PublicKey;
  maker: PublicKey;
  mint: PublicKey;
  claimPubkey: PublicKey;
  confidentialRecallIxData: Uint8Array;
  proofContextAccounts: [PublicKey, PublicKey, PublicKey];
  tokenProgramId?: PublicKey;
}): TransactionInstruction {
  if (params.confidentialRecallIxData.length === 0) {
    throw new Error("confidentialRecallIxData must not be empty");
  }
  if (params.proofContextAccounts.length !== 3) {
    throw new Error(
      `Expected exactly 3 proof context accounts, got ${params.proofContextAccounts.length}`
    );
  }

  const tokenProgramId = params.tokenProgramId ?? TOKEN_2022_PROGRAM_ID;
  const [hushLink] = deriveHushLinkPda(params.claimPubkey);
  const vaultAta = getAssociatedTokenAddressSync(params.mint, hushLink, true, tokenProgramId);
  const makerAta = getAssociatedTokenAddressSync(params.mint, params.maker, true, tokenProgramId);

  const disc = getDiscriminator("cancel_confidential_link");
  const data = Buffer.concat([
    disc,
    encodeBorshBytes(params.confidentialRecallIxData),
  ]);

  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: params.caller, isSigner: true, isWritable: true },
      { pubkey: params.maker, isSigner: false, isWritable: true },
      { pubkey: params.mint, isSigner: false, isWritable: false },
      { pubkey: makerAta, isSigner: false, isWritable: true },
      { pubkey: hushLink, isSigner: false, isWritable: true },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
      { pubkey: tokenProgramId, isSigner: false, isWritable: false },
      ...params.proofContextAccounts.map((pubkey) => ({
        pubkey,
        isSigner: false,
        isWritable: true,
      })),
    ],
    data,
  });
}

export async function createHushLink(
  input: CreateHushLinkInput
): Promise<CreateHushLinkResult> {
  const connection = input.connection || new Connection(RPC_URL, "confirmed");
  const mode: LinkSecurityMode = input.mode || "standard";
  const rawAmount =
    typeof input.amount === "bigint"
      ? input.amount
      : parseAssetAmount(input.amount, input.asset);

  if (rawAmount <= BigInt(0)) {
    throw new Error("Amount must be greater than zero");
  }

  const ttlSeconds = input.ttlSeconds ?? 7 * 86400;
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;

  let claimPubkey: PublicKey;
  let linkPda: PublicKey;
  let fragment: string;
  let secretB: string | undefined;

  if (mode === "two_channel") {
    const secrets = generateTwoChannelSecrets();
    const derived = await deriveTwoChannelKeypair(secrets.secretA, secrets.secretB);
    if (!derived) {
      throw new Error("Failed to derive two-channel claim keypair");
    }
    claimPubkey = derived.claimKeypair.publicKey;
    linkPda = derived.linkPda;
    fragment = encodeTwoChannelFragment(secrets.secretA);
    secretB = secrets.secretB;
  } else {
    const generated = generateLinkSecret();
    claimPubkey = generated.claimKeypair.publicKey;
    linkPda = generated.linkPda;
    fragment = generated.secretBase58;
  }

  const ix =
    input.asset === "SOL"
      ? buildCreateSolLinkIx({
          maker: input.signer.publicKey,
          claimPubkey,
          amount: rawAmount,
          expiresAt,
        })
      : buildCreateSplLinkIx({
          maker: input.signer.publicKey,
          claimPubkey,
          mint: input.mint,
          amount: rawAmount,
          expiresAt,
        });

  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer: input.signer.publicKey,
    blockhash,
    lastValidBlockHeight,
  }).add(ix);

  let signature: string;
  if (input.signer.signTransaction) {
    const signed = await input.signer.signTransaction(tx);
    signature = await connection.sendRawTransaction(signed.serialize(), {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
  } else if (input.signer.sendTransaction) {
    signature = await input.signer.sendTransaction(tx, connection);
  } else {
    throw new Error("Signer must provide signTransaction or sendTransaction");
  }

  await connection.confirmTransaction(
    { signature, blockhash, lastValidBlockHeight },
    "confirmed"
  );

  const origin = (input.baseUrl || "https://hushsend.site").replace(/\/+$/, "");
  return {
    claimUrl: `${origin}/c/${linkPda.toBase58()}#${fragment}`,
    linkPda: linkPda.toBase58(),
    signature,
    mode,
    secretB,
    expiresAt,
  };
}

export function getOrCreateInstantWallet(): {
  keypair: Keypair;
  publicKeyBase58: string;
  secretKeyBase58: string;
  isNew: boolean;
} {
  if (typeof window === "undefined") {
    const kp = Keypair.generate();
    return {
      keypair: kp,
      publicKeyBase58: kp.publicKey.toBase58(),
      secretKeyBase58: bs58.encode(kp.secretKey),
      isNew: true,
    };
  }

  const existing = window.localStorage.getItem(INSTANT_WALLET_STORAGE_KEY);
  if (existing) {
    try {
      const secret = bs58.decode(existing);
      const kp = Keypair.fromSecretKey(secret);
      zeroBytes(secret);
      return {
        keypair: kp,
        publicKeyBase58: kp.publicKey.toBase58(),
        secretKeyBase58: existing,
        isNew: false,
      };
    } catch {
      // fall through to regenerate if corrupted
    }
  }

  const kp = Keypair.generate();
  const encoded = bs58.encode(kp.secretKey);
  window.localStorage.setItem(INSTANT_WALLET_STORAGE_KEY, encoded);
  return {
    keypair: kp,
    publicKeyBase58: kp.publicKey.toBase58(),
    secretKeyBase58: encoded,
    isNew: true,
  };
}

export function getSavedInstantWallet(): Keypair | null {
  if (typeof window === "undefined") return null;
  const existing = window.localStorage.getItem(INSTANT_WALLET_STORAGE_KEY);
  if (!existing) return null;
  try {
    const secret = bs58.decode(existing);
    const kp = Keypair.fromSecretKey(secret);
    zeroBytes(secret);
    return kp;
  } catch {
    return null;
  }
}

export function buildCancelSplLinkIx(params: {
  caller: PublicKey;
  maker: PublicKey;
  claimPubkey: PublicKey;
  mint?: PublicKey;
}): TransactionInstruction {
  const mint = params.mint || USDC_MINT;
  const [hushLink] = deriveHushLinkPda(params.claimPubkey);
  const makerAta = getAssociatedTokenAddressSync(mint, params.maker);
  const vaultAta = getAssociatedTokenAddressSync(mint, hushLink, true);
  const data = getDiscriminator("cancel_spl_link");

  return new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: params.caller, isSigner: true, isWritable: false },
      { pubkey: params.maker, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: makerAta, isSigner: false, isWritable: true },
      { pubkey: hushLink, isSigner: false, isWritable: true },
      { pubkey: vaultAta, isSigner: false, isWritable: true },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export type HushRelayerErrorCode =
  | "TIMEOUT_BEFORE_SUBMIT"
  | "SUBMISSION_OUTCOME_UNKNOWN"
  | "RELAYER_REJECTED"
  | "INVALID_RELAYER_RESPONSE";

export class HushRelayerError extends Error {
  readonly code: HushRelayerErrorCode;
  readonly linkPda?: string;
  readonly status?: number;

  constructor(
    code: HushRelayerErrorCode,
    message: string,
    opts?: { linkPda?: string; status?: number }
  ) {
    super(message);
    this.name = "HushRelayerError";
    this.code = code;
    this.linkPda = opts?.linkPda;
    this.status = opts?.status;
  }
}

export interface ClaimHushLinkInput {
  connection?: Connection;
  claimUrl: string;
  recipient: PublicKey | string;
  secretB?: string;
  relayerUrl?: string;
  relayerTimeoutMs?: number;
  signal?: AbortSignal;
  feePayerSigner?: LinkSigner;
}

async function fetchRelayerJson<T>(
  url: string,
  init?: RequestInit,
  timeoutMs = 15_000,
  externalSignal?: AbortSignal
): Promise<{ ok: boolean; status: number; data: T }> {
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let res: Response;
  let rawText: string;
  try {
    res = await fetch(url, { ...init, signal: controller.signal });
    rawText = await res.text();
  } catch (err: unknown) {
    const isPost = (init?.method || "GET").toUpperCase() === "POST";
    const code: HushRelayerErrorCode = isPost
      ? "SUBMISSION_OUTCOME_UNKNOWN"
      : "TIMEOUT_BEFORE_SUBMIT";
    if (timedOut) {
      throw new HushRelayerError(
        code,
        isPost
          ? `Relayer POST timed out after ${timeoutMs}ms; transaction may have been broadcast. Check link PDA status before retrying.`
          : `Relayer metadata request timed out after ${timeoutMs}ms`
      );
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw new HushRelayerError(code, "Relayer request aborted by caller");
    }
    const detail = err instanceof Error ? err.message : "Network error";
    throw new HushRelayerError(
      code,
      isPost
        ? `Relayer POST connection interrupted (${detail}); transaction outcome unknown. Check link PDA status before retrying.`
        : `Relayer network request failed: ${detail}`
    );
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  if (!rawText) {
    throw new HushRelayerError(
      "INVALID_RELAYER_RESPONSE",
      `Relayer returned empty response (HTTP ${res.status})`,
      { status: res.status }
    );
  }

  let parsed: T;
  try {
    parsed = JSON.parse(rawText) as T;
  } catch {
    const snippet = rawText.replace(/\s+/g, " ").trim().slice(0, 120);
    throw new HushRelayerError(
      "INVALID_RELAYER_RESPONSE",
      `Relayer returned non-JSON response (HTTP ${res.status}): ${snippet}`,
      { status: res.status }
    );
  }

  return { ok: res.ok, status: res.status, data: parsed };
}

export interface ClaimHushLinkResult {
  linkPda: string;
  asset: AssetKind;
  amount: bigint;
  signature: string;
  explorerUrl: string;
  gasless: boolean;
}

export interface RecallHushLinkInput {
  connection?: Connection;
  claimUrl: string;
  signer: LinkSigner;
  secretB?: string;
}

export interface RecallHushLinkResult {
  linkPda: string;
  asset: AssetKind;
  amount: bigint;
  signature: string;
  explorerUrl: string;
}

async function resolveClaimKeypairFromUrl(
  claimUrl: string,
  secretB?: string
): Promise<{ claimKeypair: Keypair; linkPda: PublicKey }> {
  let parsed: URL;
  try {
    parsed = new URL(claimUrl);
  } catch {
    throw new Error("Invalid claimUrl format");
  }

  const fragment = parsed.hash.replace(/^#/, "").trim();
  if (!fragment) {
    throw new Error("Missing claim secret in URL #fragment");
  }

  let claimKeypair: Keypair | null = null;
  let linkPda: PublicKey;

  const twoChannel = parseTwoChannelFragment(fragment);
  if (twoChannel.isTwoChannel) {
    if (!secretB || !secretB.trim()) {
      throw new Error("Two-channel link requires secretB");
    }
    const derived = await deriveTwoChannelKeypair(twoChannel.secretA, secretB.trim());
    if (!derived) {
      throw new Error("Failed to derive two-channel claim keypair");
    }
    claimKeypair = derived.claimKeypair;
    linkPda = derived.linkPda;
  } else {
    claimKeypair = keypairFromFragmentSecret(fragment);
    if (!claimKeypair) {
      throw new Error("Invalid claim secret in URL #fragment");
    }
    [linkPda] = deriveHushLinkPda(claimKeypair.publicKey);
  }

  const pathParts = parsed.pathname.split("/").filter(Boolean);
  const urlPda = pathParts[pathParts.length - 1];
  if (urlPda && urlPda !== linkPda.toBase58()) {
    zeroBytes(claimKeypair.secretKey);
    throw new Error("Claim secret does not match link PDA in URL");
  }

  return { claimKeypair, linkPda };
}

export async function claimHushLink(
  input: ClaimHushLinkInput
): Promise<ClaimHushLinkResult> {
  const connection = input.connection || new Connection(RPC_URL, "confirmed");
  const recipient =
    typeof input.recipient === "string"
      ? new PublicKey(input.recipient)
      : input.recipient;

  const { claimKeypair, linkPda } = await resolveClaimKeypairFromUrl(
    input.claimUrl,
    input.secretB
  );

  try {
    const link = await fetchHushLink(connection, linkPda);
    if (!link) {
      throw new Error("Hush Link not found on-chain or already settled");
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (link.expiresAt <= nowSec) {
      throw new Error("This Hush Link has expired");
    }

    const useGasless = !input.feePayerSigner;
    let feePayer: PublicKey;
    let relayerEndpoint = "";

    if (useGasless) {
      relayerEndpoint = (
        input.relayerUrl ||
        (typeof window !== "undefined" ? "/api/claim" : "https://hushsend.site/api/claim")
      ).replace(/\/+$/, "");

      const metaRes = await fetchRelayerJson<{
        available?: boolean;
        feePayer?: string;
        error?: string;
      }>(relayerEndpoint, undefined, input.relayerTimeoutMs, input.signal);
      if (!metaRes.ok || !metaRes.data.available || !metaRes.data.feePayer) {
        throw new HushRelayerError(
          "RELAYER_REJECTED",
          metaRes.data.error || `Gasless relayer unavailable (HTTP ${metaRes.status})`,
          { linkPda: linkPda.toBase58(), status: metaRes.status }
        );
      }
      feePayer = new PublicKey(metaRes.data.feePayer);
    } else {
      feePayer = input.feePayerSigner!.publicKey;
    }

    const ix =
      link.asset === "SOL"
        ? buildClaimSolLinkIx({
            feePayer,
            claimAuthority: claimKeypair.publicKey,
            maker: link.maker,
            recipient,
          })
        : buildClaimSplLinkIx({
            feePayer,
            claimAuthority: claimKeypair.publicKey,
            maker: link.maker,
            recipient,
            mint: link.mint || USDC_MINT,
            relayerFee: BigInt(0),
          });

    const { blockhash, lastValidBlockHeight } =
      await connection.getLatestBlockhash("confirmed");
    const tx = new Transaction({
      feePayer,
      blockhash,
      lastValidBlockHeight,
    }).add(ix);

    tx.partialSign(claimKeypair);

    let signature: string;
    if (useGasless) {
      const serialized = Buffer.from(
        tx.serialize({ requireAllSignatures: false, verifySignatures: false })
      ).toString("base64");

      let claimRes: {
        ok: boolean;
        status: number;
        data: { signature?: string; error?: string };
      };
      try {
        claimRes = await fetchRelayerJson<{
          signature?: string;
          error?: string;
        }>(
          relayerEndpoint,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ transaction: serialized }),
          },
          input.relayerTimeoutMs,
          input.signal
        );
      } catch (err: unknown) {
        if (err instanceof HushRelayerError) {
          if (err.code === "SUBMISSION_OUTCOME_UNKNOWN") {
            const postCheck = await fetchHushLink(connection, linkPda).catch(() => link);
            if (!postCheck) {
              return {
                linkPda: linkPda.toBase58(),
                asset: link.asset,
                amount: link.amount,
                signature: "",
                explorerUrl: getExplorerTxUrl("").replace("/tx/", "/address/") + linkPda.toBase58(),
                gasless: true,
              };
            }
          }
          throw new HushRelayerError(err.code, err.message, {
            linkPda: linkPda.toBase58(),
            status: err.status,
          });
        }
        throw err;
      }
      if (!claimRes.ok || !claimRes.data.signature) {
        throw new HushRelayerError(
          "RELAYER_REJECTED",
          claimRes.data.error || `Gasless relayer claim failed (HTTP ${claimRes.status})`,
          { linkPda: linkPda.toBase58(), status: claimRes.status }
        );
      }
      signature = claimRes.data.signature;
    } else if (input.feePayerSigner!.signTransaction) {
      const signed = await input.feePayerSigner!.signTransaction(tx);
      signature = await connection.sendRawTransaction(signed.serialize(), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
      });
      await connection.confirmTransaction(
        { signature, blockhash, lastValidBlockHeight },
        "confirmed"
      );
    } else if (input.feePayerSigner!.sendTransaction) {
      signature = await input.feePayerSigner!.sendTransaction(tx, connection);
      await connection.confirmTransaction(
        { signature, blockhash, lastValidBlockHeight },
        "confirmed"
      );
    } else {
      throw new Error("feePayerSigner must provide signTransaction or sendTransaction");
    }

    return {
      linkPda: linkPda.toBase58(),
      asset: link.asset,
      amount: link.amount,
      signature,
      explorerUrl: getExplorerTxUrl(signature),
      gasless: useGasless,
    };
  } finally {
    zeroBytes(claimKeypair.secretKey);
  }
}

export async function recallHushLink(
  input: RecallHushLinkInput
): Promise<RecallHushLinkResult> {
  const connection = input.connection || new Connection(RPC_URL, "confirmed");
  const { claimKeypair, linkPda } = await resolveClaimKeypairFromUrl(
    input.claimUrl,
    input.secretB
  );
  const claimPubkey = claimKeypair.publicKey;
  zeroBytes(claimKeypair.secretKey);

  const link = await fetchHushLink(connection, linkPda);
  if (!link) {
    throw new Error("Hush Link not found on-chain or already settled");
  }

  if (!link.maker.equals(input.signer.publicKey)) {
    throw new Error("Signer is not the maker of this Hush Link");
  }

  const ix =
    link.asset === "SOL"
      ? buildCancelSolLinkIx({
          caller: input.signer.publicKey,
          maker: link.maker,
          claimPubkey,
        })
      : buildCancelSplLinkIx({
          caller: input.signer.publicKey,
          maker: link.maker,
          claimPubkey,
          mint: link.mint || USDC_MINT,
        });

  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer: input.signer.publicKey,
    blockhash,
    lastValidBlockHeight,
  }).add(ix);

  let signature: string;
  if (input.signer.signTransaction) {
    const signed = await input.signer.signTransaction(tx);
    signature = await connection.sendRawTransaction(signed.serialize(), {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
  } else if (input.signer.sendTransaction) {
    signature = await input.signer.sendTransaction(tx, connection);
  } else {
    throw new Error("Signer must provide signTransaction or sendTransaction");
  }

  await connection.confirmTransaction(
    { signature, blockhash, lastValidBlockHeight },
    "confirmed"
  );

  return {
    linkPda: linkPda.toBase58(),
    asset: link.asset,
    amount: link.amount,
    signature,
    explorerUrl: getExplorerTxUrl(signature),
  };
}

export interface BatchLinkItemInput {
  asset?: AssetKind;
  amount: string | bigint;
  ttlSeconds?: number;
  mode?: LinkSecurityMode;
  mint?: PublicKey;
}

export type BatchTransactionVersion = "legacy" | "v1";

export interface BatchV1TransactionConfig {
  computeUnitLimit?: number;
  loadedAccountsDataSizeLimit?: number;
  priorityFeeLamports?: bigint;
  heapSize?: number;
}

export interface CreateBatchHushLinksInput {
  connection?: Connection;
  signer: LinkSigner;
  batchId?: string;
  items: BatchLinkItemInput[];
  defaultAsset?: AssetKind;
  defaultTtlSeconds?: number;
  defaultMode?: LinkSecurityMode;
  defaultMint?: PublicKey;
  baseUrl?: string;
  transactionVersion?: BatchTransactionVersion;
  v1Config?: BatchV1TransactionConfig;
  maxAccountsPerTx?: number;
  maxBytesPerTx?: number;
  skipExisting?: boolean;
  onProgress?: (progress: {
    completedChunks: number;
    totalChunks: number;
    completedItems: number;
    totalItems: number;
  }) => void;
}

export interface BatchItemOutcome {
  index: number;
  claimUrl: string;
  linkPda: string;
  mode: LinkSecurityMode;
  secretB?: string;
  expiresAt: number;
  alreadyExisted: boolean;
  signature?: string;
}

export interface BatchChunkFailure {
  chunkIndex: number;
  itemIndices: number[];
  error: string;
}

export interface CreateBatchHushLinksResult {
  batchId: string;
  items: BatchItemOutcome[];
  signatures: string[];
  failedChunks: BatchChunkFailure[];
}

export interface RecallBatchHushLinksInput {
  connection?: Connection;
  signer: LinkSigner;
  batchId: string;
  count: number;
  defaultMode?: LinkSecurityMode;
  transactionVersion?: BatchTransactionVersion;
  v1Config?: BatchV1TransactionConfig;
  maxAccountsPerTx?: number;
  maxBytesPerTx?: number;
}

export interface RecallBatchItemOutcome {
  index: number;
  linkPda: string;
  asset: AssetKind;
  amount: bigint;
  recalled: boolean;
  reason?: string;
}

export interface RecallBatchHushLinksResult {
  batchId: string;
  items: RecallBatchItemOutcome[];
  signatures: string[];
  failedChunks: BatchChunkFailure[];
}

export interface BatchableLinkSigner extends LinkSigner {
  signAllTransactions?: <T extends Transaction>(txs: T[]) => Promise<T[]>;
}

const BATCH_ITEM_DOMAIN = new TextEncoder().encode("hush-links:v1:batch-item");
const BATCH_TWOC_DOMAIN = new TextEncoder().encode("hush-links:v1:batch-two-channel");

export async function deriveBatchItemSecrets(params: {
  maker: PublicKey;
  batchId: string;
  index: number;
  mode?: LinkSecurityMode;
}): Promise<{
  claimKeypair: Keypair;
  linkPda: PublicKey;
  fragment: string;
  secretB?: string;
}> {
  if (!Number.isInteger(params.index) || params.index < 0 || params.index > 0xffffffff) {
    throw new Error(`Invalid batch item index: ${params.index}`);
  }
  const batchBytes = new TextEncoder().encode(params.batchId);
  const idxBuf = new Uint8Array(4);
  new DataView(idxBuf.buffer).setUint32(0, params.index, true);
  const makerBytes = params.maker.toBuffer();

  const payload = new Uint8Array(
    BATCH_ITEM_DOMAIN.length + makerBytes.length + 4 + batchBytes.length + 4
  );
  let offset = 0;
  payload.set(BATCH_ITEM_DOMAIN, offset);
  offset += BATCH_ITEM_DOMAIN.length;
  payload.set(makerBytes, offset);
  offset += makerBytes.length;

  const bLen = new Uint8Array(4);
  new DataView(bLen.buffer).setUint32(0, batchBytes.length, true);
  payload.set(bLen, offset);
  offset += 4;
  payload.set(batchBytes, offset);
  offset += batchBytes.length;
  payload.set(idxBuf, offset);

  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", payload));
  zeroBytes(payload);

  const mode = params.mode || "standard";
  if (mode === "two_channel") {
    const secretA = toBase64Url(digest.subarray(0, 16));
    const tcPayload = new Uint8Array(BATCH_TWOC_DOMAIN.length + digest.length);
    tcPayload.set(BATCH_TWOC_DOMAIN, 0);
    tcPayload.set(digest, BATCH_TWOC_DOMAIN.length);
    const tcDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", tcPayload));
    zeroBytes(tcPayload);
    const secretB = toBase64Url(tcDigest.subarray(0, 16));
    zeroBytes(tcDigest);
    zeroBytes(digest);

    const derived = await deriveTwoChannelKeypair(secretA, secretB);
    if (!derived) {
      throw new Error("Failed to derive batch two-channel keypair");
    }
    return {
      claimKeypair: derived.claimKeypair,
      linkPda: derived.linkPda,
      fragment: encodeTwoChannelFragment(secretA),
      secretB,
    };
  }

  const claimKeypair = Keypair.fromSeed(digest);
  const [linkPda] = deriveHushLinkPda(claimKeypair.publicKey);
  const fragment = bs58.encode(digest);
  zeroBytes(digest);

  return {
    claimKeypair,
    linkPda,
    fragment,
  };
}

export function serializeV1Message(params: {
  feePayer: PublicKey;
  recentBlockhash: string;
  instructions: TransactionInstruction[];
  config?: BatchV1TransactionConfig;
}): Uint8Array {
  const accountMeta = new Map<
    string,
    { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }
  >();

  const registerKey = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => {
    const k = pubkey.toBase58();
    const existing = accountMeta.get(k);
    if (existing) {
      existing.isSigner = existing.isSigner || isSigner;
      existing.isWritable = existing.isWritable || isWritable;
    } else {
      accountMeta.set(k, { pubkey, isSigner, isWritable });
    }
  };

  registerKey(params.feePayer, true, true);
  for (const ix of params.instructions) {
    for (const k of ix.keys) {
      registerKey(k.pubkey, k.isSigner, k.isWritable);
    }
    registerKey(ix.programId, false, false);
  }

  const feePayerStr = params.feePayer.toBase58();
  const signedWritable: PublicKey[] = [params.feePayer];
  const signedReadonly: PublicKey[] = [];
  const unsignedWritable: PublicKey[] = [];
  const unsignedReadonly: PublicKey[] = [];

  for (const [keyStr, meta] of accountMeta.entries()) {
    if (keyStr === feePayerStr) continue;
    if (meta.isSigner && meta.isWritable) {
      signedWritable.push(meta.pubkey);
    } else if (meta.isSigner) {
      signedReadonly.push(meta.pubkey);
    } else if (meta.isWritable) {
      unsignedWritable.push(meta.pubkey);
    } else {
      unsignedReadonly.push(meta.pubkey);
    }
  }

  const staticAccountKeys = [
    ...signedWritable,
    ...signedReadonly,
    ...unsignedWritable,
    ...unsignedReadonly,
  ];
  const indexByKey = new Map<string, number>();
  staticAccountKeys.forEach((pk, idx) => indexByKey.set(pk.toBase58(), idx));

  const numRequiredSignatures = signedWritable.length + signedReadonly.length;
  const numReadonlySignedAccounts = signedReadonly.length;
  const numReadonlyUnsignedAccounts = unsignedReadonly.length;

  const cfg = params.config || {};
  const computeUnitLimit = cfg.computeUnitLimit ?? 1_200_000;
  const loadedAccountsDataSizeLimit = cfg.loadedAccountsDataSizeLimit ?? 32 * 1024 * 1024;
  let configMask = 0;
  const configChunks: Uint8Array[] = [];

  if (cfg.priorityFeeLamports !== undefined && cfg.priorityFeeLamports > BigInt(0)) {
    configMask |= 0b00011;
    const buf = new Uint8Array(8);
    new DataView(buf.buffer).setBigUint64(0, cfg.priorityFeeLamports, true);
    configChunks.push(buf);
  }
  if (computeUnitLimit > 0) {
    configMask |= 0b00100;
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, computeUnitLimit, true);
    configChunks.push(buf);
  }
  if (loadedAccountsDataSizeLimit > 0) {
    configMask |= 0b01000;
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, loadedAccountsDataSizeLimit, true);
    configChunks.push(buf);
  }
  if (cfg.heapSize !== undefined && cfg.heapSize > 0) {
    configMask |= 0b10000;
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, cfg.heapSize, true);
    configChunks.push(buf);
  }

  const maskBuf = new Uint8Array(4);
  new DataView(maskBuf.buffer).setUint32(0, configMask, true);

  const blockhashBytes = bs58.decode(params.recentBlockhash);
  if (blockhashBytes.length !== 32) {
    throw new Error("Invalid recentBlockhash length");
  }

  const out: number[] = [];
  out.push(0x81); // VERSION_PREFIX_MASK | 1
  out.push(numRequiredSignatures, numReadonlySignedAccounts, numReadonlyUnsignedAccounts);
  out.push(...maskBuf);
  out.push(...blockhashBytes);
  out.push(params.instructions.length);
  out.push(staticAccountKeys.length);
  for (const pk of staticAccountKeys) {
    out.push(...pk.toBytes());
  }
  for (const chunk of configChunks) {
    out.push(...chunk);
  }
  for (const ix of params.instructions) {
    const programIdIndex = indexByKey.get(ix.programId.toBase58());
    if (programIdIndex === undefined) {
      throw new Error("Missing programId in staticAccountKeys");
    }
    out.push(programIdIndex);
    out.push(ix.keys.length);
    out.push(ix.data.length & 0xff, (ix.data.length >> 8) & 0xff);
  }
  for (const ix of params.instructions) {
    for (const k of ix.keys) {
      const idx = indexByKey.get(k.pubkey.toBase58());
      if (idx === undefined) {
        throw new Error("Missing instruction account in staticAccountKeys");
      }
      out.push(idx);
    }
    out.push(...ix.data);
  }

  return new Uint8Array(out);
}

export function serializeV1Transaction(params: {
  feePayer: PublicKey;
  recentBlockhash: string;
  instructions: TransactionInstruction[];
  signatures?: Uint8Array[];
  config?: BatchV1TransactionConfig;
}): Uint8Array {
  const messageBytes = serializeV1Message(params);
  const sigCount = messageBytes[1];
  const sigs = params.signatures || [];
  const totalLen = messageBytes.length + sigCount * 64;
  const out = new Uint8Array(totalLen);
  out.set(messageBytes, 0);
  for (let i = 0; i < sigCount; i++) {
    const sig = sigs[i];
    if (sig && sig.length === 64) {
      out.set(sig, messageBytes.length + i * 64);
    }
  }
  return out;
}

function estimateTxByteSize(params: {
  ixs: TransactionInstruction[];
  feePayer: PublicKey;
  blockhash: string;
  version: BatchTransactionVersion;
  v1Config?: BatchV1TransactionConfig;
}): number {
  if (params.version === "v1") {
    return serializeV1Transaction({
      feePayer: params.feePayer,
      recentBlockhash: params.blockhash,
      instructions: params.ixs,
      config: params.v1Config,
    }).length;
  }
  const tx = new Transaction({
    feePayer: params.feePayer,
    blockhash: params.blockhash,
    lastValidBlockHeight: 1_000_000,
  });
  for (const ix of params.ixs) {
    tx.add(ix);
  }
  try {
    return tx.serialize({ requireAllSignatures: false, verifySignatures: false }).length;
  } catch {
    const msgLen = tx.compileMessage().serialize().length;
    const sigCount = tx.compileMessage().header.numRequiredSignatures || 1;
    return 1 + sigCount * 64 + msgLen;
  }
}

function packInstructionsIntoChunks<TItem>(params: {
  entries: Array<{ meta: TItem; ix: TransactionInstruction }>;
  feePayer: PublicKey;
  blockhash: string;
  version: BatchTransactionVersion;
  v1Config?: BatchV1TransactionConfig;
  maxAccountsPerTx: number;
  maxBytesPerTx: number;
}): Array<Array<{ meta: TItem; ix: TransactionInstruction }>> {
  const chunks: Array<Array<{ meta: TItem; ix: TransactionInstruction }>> = [];
  let current: Array<{ meta: TItem; ix: TransactionInstruction }> = [];
  let currentKeys = new Set<string>([params.feePayer.toBase58()]);

  for (const entry of params.entries) {
    const nextKeys = new Set<string>(currentKeys);
    nextKeys.add(entry.ix.programId.toBase58());
    for (const k of entry.ix.keys) {
      nextKeys.add(k.pubkey.toBase58());
    }

    const candidate = [...current, entry];
    const byteSize = estimateTxByteSize({
      ixs: candidate.map((c) => c.ix),
      feePayer: params.feePayer,
      blockhash: params.blockhash,
      version: params.version,
      v1Config: params.v1Config,
    });

    const exceedsAccounts = nextKeys.size > params.maxAccountsPerTx;
    const exceedsBytes = byteSize > params.maxBytesPerTx;
    const exceedsIxCount = candidate.length > 64;

    if (current.length > 0 && (exceedsAccounts || exceedsBytes || exceedsIxCount)) {
      chunks.push(current);
      current = [entry];
      currentKeys = new Set<string>([
        params.feePayer.toBase58(),
        entry.ix.programId.toBase58(),
      ]);
      for (const k of entry.ix.keys) {
        currentKeys.add(k.pubkey.toBase58());
      }
    } else {
      current = candidate;
      currentKeys = nextKeys;
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

export interface V1CapableLinkSigner extends BatchableLinkSigner {
  signV1Message?: (messageBytes: Uint8Array) => Promise<Uint8Array>;
}

async function signAndSendChunk(params: {
  connection: Connection;
  signer: V1CapableLinkSigner;
  instructions: TransactionInstruction[];
  blockhash: string;
  lastValidBlockHeight: number;
  version: BatchTransactionVersion;
  v1Config?: BatchV1TransactionConfig;
  preSignedLegacyTx?: Transaction;
}): Promise<string> {
  let signature: string;

  if (params.version === "v1") {
    if (!params.signer.signV1Message) {
      throw new Error(
        "transactionVersion 'v1' requires signer.signV1Message(messageBytes)"
      );
    }
    const msgBytes = serializeV1Message({
      feePayer: params.signer.publicKey,
      recentBlockhash: params.blockhash,
      instructions: params.instructions,
      config: params.v1Config,
    });
    const sigBytes = await params.signer.signV1Message(msgBytes);
    const rawV1 = serializeV1Transaction({
      feePayer: params.signer.publicKey,
      recentBlockhash: params.blockhash,
      instructions: params.instructions,
      signatures: [sigBytes],
      config: params.v1Config,
    });
    signature = await params.connection.sendRawTransaction(rawV1, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });
  } else if (params.preSignedLegacyTx) {
    signature = await params.connection.sendRawTransaction(
      params.preSignedLegacyTx.serialize(),
      { skipPreflight: false, preflightCommitment: "confirmed" }
    );
  } else {
    const tx = new Transaction({
      feePayer: params.signer.publicKey,
      blockhash: params.blockhash,
      lastValidBlockHeight: params.lastValidBlockHeight,
    });
    for (const ix of params.instructions) {
      tx.add(ix);
    }
    if (params.signer.signTransaction) {
      const signed = await params.signer.signTransaction(tx);
      signature = await params.connection.sendRawTransaction(signed.serialize(), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
      });
    } else if (params.signer.sendTransaction) {
      signature = await params.signer.sendTransaction(tx, params.connection);
    } else {
      throw new Error(
        "Signer must provide signTransaction, signAllTransactions, or sendTransaction"
      );
    }
  }

  await params.connection.confirmTransaction(
    {
      signature,
      blockhash: params.blockhash,
      lastValidBlockHeight: params.lastValidBlockHeight,
    },
    "confirmed"
  );
  return signature;
}

export async function createBatchHushLinks(
  input: CreateBatchHushLinksInput
): Promise<CreateBatchHushLinksResult> {
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new Error("Batch requires at least one item");
  }

  const connection = input.connection || new Connection(RPC_URL, "confirmed");
  const version: BatchTransactionVersion = input.transactionVersion || "legacy";
  const maxAccountsPerTx = input.maxAccountsPerTx ?? 64;
  const maxBytesPerTx = input.maxBytesPerTx ?? (version === "v1" ? 4096 : 1232);
  const skipExisting = input.skipExisting ?? true;
  const batchId =
    input.batchId && input.batchId.trim()
      ? input.batchId.trim()
      : `batch_${Date.now().toString(36)}_${toBase64Url(crypto.getRandomValues(new Uint8Array(6)))}`;
  const origin = (input.baseUrl || "https://hushsend.site").replace(/\/+$/, "");
  const nowSec = Math.floor(Date.now() / 1000);

  interface PreparedItem {
    index: number;
    asset: AssetKind;
    mode: LinkSecurityMode;
    claimUrl: string;
    linkPda: PublicKey;
    secretB?: string;
    expiresAt: number;
    ix: TransactionInstruction;
  }

  const prepared: PreparedItem[] = [];

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    const asset: AssetKind = item.asset || input.defaultAsset || "SOL";
    const mode: LinkSecurityMode = item.mode || input.defaultMode || "standard";
    const ttlSeconds = item.ttlSeconds ?? input.defaultTtlSeconds ?? 7 * 86400;
    const expiresAt = nowSec + ttlSeconds;
    const rawAmount =
      typeof item.amount === "bigint"
        ? item.amount
        : parseAssetAmount(item.amount, asset);

    if (rawAmount <= BigInt(0)) {
      throw new Error(`Batch item ${i} amount must be greater than zero`);
    }

    const derived = await deriveBatchItemSecrets({
      maker: input.signer.publicKey,
      batchId,
      index: i,
      mode,
    });
    zeroBytes(derived.claimKeypair.secretKey);

    const ix =
      asset === "SOL"
        ? buildCreateSolLinkIx({
            maker: input.signer.publicKey,
            claimPubkey: derived.claimKeypair.publicKey,
            amount: rawAmount,
            expiresAt,
          })
        : buildCreateSplLinkIx({
            maker: input.signer.publicKey,
            claimPubkey: derived.claimKeypair.publicKey,
            mint: item.mint || input.defaultMint,
            amount: rawAmount,
            expiresAt,
          });

    prepared.push({
      index: i,
      asset,
      mode,
      claimUrl: `${origin}/c/${derived.linkPda.toBase58()}#${derived.fragment}`,
      linkPda: derived.linkPda,
      secretB: derived.secretB,
      expiresAt,
      ix,
    });
  }

  const existingSet = new Set<string>();
  if (skipExisting) {
    const accounts = await connection.getMultipleAccountsInfo(
      prepared.map((p) => p.linkPda),
      "confirmed"
    );
    for (let i = 0; i < accounts.length; i++) {
      const info = accounts[i];
      if (info && info.owner.equals(PROGRAM_ID) && info.data.length >= 115) {
        existingSet.add(prepared[i].linkPda.toBase58());
      }
    }
  }

  const pendingEntries = prepared
    .filter((p) => !existingSet.has(p.linkPda.toBase58()))
    .map((p) => ({ meta: p, ix: p.ix }));

  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");

  const chunks = packInstructionsIntoChunks({
    entries: pendingEntries,
    feePayer: input.signer.publicKey,
    blockhash,
    version,
    v1Config: input.v1Config,
    maxAccountsPerTx,
    maxBytesPerTx,
  });

  const batchSigner = input.signer as V1CapableLinkSigner;
  let preSignedLegacyTxs: Transaction[] | undefined;
  if (version === "legacy" && chunks.length > 1 && batchSigner.signAllTransactions) {
    const txList = chunks.map((chunk) => {
      const tx = new Transaction({
        feePayer: input.signer.publicKey,
        blockhash,
        lastValidBlockHeight,
      });
      for (const entry of chunk) {
        tx.add(entry.ix);
      }
      return tx;
    });
    try {
      preSignedLegacyTxs = await batchSigner.signAllTransactions(txList);
    } catch {
      preSignedLegacyTxs = undefined;
    }
  }

  const outcomesByIndex = new Map<number, BatchItemOutcome>();
  for (const p of prepared) {
    const existed = existingSet.has(p.linkPda.toBase58());
    outcomesByIndex.set(p.index, {
      index: p.index,
      claimUrl: p.claimUrl,
      linkPda: p.linkPda.toBase58(),
      mode: p.mode,
      secretB: p.secretB,
      expiresAt: p.expiresAt,
      alreadyExisted: existed,
    });
  }

  const signatures: string[] = [];
  const failedChunks: BatchChunkFailure[] = [];
  let completedItems = prepared.length - pendingEntries.length;

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx];
    const itemIndices = chunk.map((e) => e.meta.index);
    try {
      const sig = await signAndSendChunk({
        connection,
        signer: batchSigner,
        instructions: chunk.map((e) => e.ix),
        blockhash,
        lastValidBlockHeight,
        version,
        v1Config: input.v1Config,
        preSignedLegacyTx: preSignedLegacyTxs?.[cIdx],
      });
      signatures.push(sig);
      completedItems += chunk.length;
      for (const entry of chunk) {
        const cur = outcomesByIndex.get(entry.meta.index)!;
        outcomesByIndex.set(entry.meta.index, {
          ...cur,
          signature: sig,
        });
      }
    } catch (err: unknown) {
      failedChunks.push({
        chunkIndex: cIdx,
        itemIndices,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    input.onProgress?.({
      completedChunks: cIdx + 1,
      totalChunks: chunks.length,
      completedItems,
      totalItems: prepared.length,
    });
  }

  return {
    batchId,
    items: Array.from(outcomesByIndex.values()).sort((a, b) => a.index - b.index),
    signatures,
    failedChunks,
  };
}

export async function recallBatchHushLinks(
  input: RecallBatchHushLinksInput
): Promise<RecallBatchHushLinksResult> {
  if (!input.batchId || !input.batchId.trim()) {
    throw new Error("batchId is required for batch recall");
  }
  if (!Number.isInteger(input.count) || input.count <= 0) {
    throw new Error("count must be a positive integer");
  }

  const connection = input.connection || new Connection(RPC_URL, "confirmed");
  const version: BatchTransactionVersion = input.transactionVersion || "legacy";
  const maxAccountsPerTx = input.maxAccountsPerTx ?? 64;
  const maxBytesPerTx = input.maxBytesPerTx ?? (version === "v1" ? 4096 : 1232);

  const derivedList: Array<{
    index: number;
    claimPubkey: PublicKey;
    linkPda: PublicKey;
  }> = [];

  for (let i = 0; i < input.count; i++) {
    const d = await deriveBatchItemSecrets({
      maker: input.signer.publicKey,
      batchId: input.batchId.trim(),
      index: i,
      mode: input.defaultMode || "standard",
    });
    zeroBytes(d.claimKeypair.secretKey);
    derivedList.push({
      index: i,
      claimPubkey: d.claimKeypair.publicKey,
      linkPda: d.linkPda,
    });
  }

  const infos = await connection.getMultipleAccountsInfo(
    derivedList.map((d) => d.linkPda),
    "confirmed"
  );

  const recallEntries: Array<{
    meta: { index: number; linkPda: PublicKey; asset: AssetKind; amount: bigint };
    ix: TransactionInstruction;
  }> = [];
  const outcomesByIndex = new Map<number, RecallBatchItemOutcome>();

  for (let i = 0; i < derivedList.length; i++) {
    const item = derivedList[i];
    const info = infos[i];
    if (!info || !info.owner.equals(PROGRAM_ID) || info.data.length < 115) {
      outcomesByIndex.set(item.index, {
        index: item.index,
        linkPda: item.linkPda.toBase58(),
        asset: "SOL",
        amount: BigInt(0),
        recalled: false,
        reason: "Not found on-chain or already settled",
      });
      continue;
    }

    const data = info.data;
    const maker = new PublicKey(data.subarray(8, 40));
    if (!maker.equals(input.signer.publicKey)) {
      outcomesByIndex.set(item.index, {
        index: item.index,
        linkPda: item.linkPda.toBase58(),
        asset: "SOL",
        amount: BigInt(0),
        recalled: false,
        reason: "Signer is not the maker",
      });
      continue;
    }

    const hasMint = data[72] === 1;
    let offset = 73;
    let mint: PublicKey | null = null;
    if (hasMint) {
      mint = new PublicKey(data.subarray(offset, offset + 32));
      offset += 32;
    }
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const amount = view.getBigUint64(offset, true);
    const asset: AssetKind = mint ? "USDC" : "SOL";

    const ix =
      asset === "SOL"
        ? buildCancelSolLinkIx({
            caller: input.signer.publicKey,
            maker,
            claimPubkey: item.claimPubkey,
          })
        : buildCancelSplLinkIx({
            caller: input.signer.publicKey,
            maker,
            claimPubkey: item.claimPubkey,
            mint: mint || USDC_MINT,
          });

    recallEntries.push({
      meta: { index: item.index, linkPda: item.linkPda, asset, amount },
      ix,
    });
    outcomesByIndex.set(item.index, {
      index: item.index,
      linkPda: item.linkPda.toBase58(),
      asset,
      amount,
      recalled: false,
    });
  }

  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");

  const chunks = packInstructionsIntoChunks({
    entries: recallEntries,
    feePayer: input.signer.publicKey,
    blockhash,
    version,
    v1Config: input.v1Config,
    maxAccountsPerTx,
    maxBytesPerTx,
  });

  const batchSigner = input.signer as V1CapableLinkSigner;
  let preSignedLegacyTxs: Transaction[] | undefined;
  if (version === "legacy" && chunks.length > 1 && batchSigner.signAllTransactions) {
    const txList = chunks.map((chunk) => {
      const tx = new Transaction({
        feePayer: input.signer.publicKey,
        blockhash,
        lastValidBlockHeight,
      });
      for (const entry of chunk) {
        tx.add(entry.ix);
      }
      return tx;
    });
    try {
      preSignedLegacyTxs = await batchSigner.signAllTransactions(txList);
    } catch {
      preSignedLegacyTxs = undefined;
    }
  }

  const signatures: string[] = [];
  const failedChunks: BatchChunkFailure[] = [];

  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const chunk = chunks[cIdx];
    try {
      const sig = await signAndSendChunk({
        connection,
        signer: batchSigner,
        instructions: chunk.map((e) => e.ix),
        blockhash,
        lastValidBlockHeight,
        version,
        v1Config: input.v1Config,
        preSignedLegacyTx: preSignedLegacyTxs?.[cIdx],
      });
      signatures.push(sig);
      for (const entry of chunk) {
        outcomesByIndex.set(entry.meta.index, {
          index: entry.meta.index,
          linkPda: entry.meta.linkPda.toBase58(),
          asset: entry.meta.asset,
          amount: entry.meta.amount,
          recalled: true,
        });
      }
    } catch (err: unknown) {
      failedChunks.push({
        chunkIndex: cIdx,
        itemIndices: chunk.map((e) => e.meta.index),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    batchId: input.batchId.trim(),
    items: Array.from(outcomesByIndex.values()).sort((a, b) => a.index - b.index),
    signatures,
    failedChunks,
  };
}

export interface HushClientConfig {
  connection?: Connection;
  rpcUrl?: string;
  signer?: LinkSigner;
  relayerUrl?: string;
  relayerTimeoutMs?: number;
  baseUrl?: string;
}

export function createHushClient(config: HushClientConfig = {}) {
  const connection =
    config.connection || new Connection(config.rpcUrl || RPC_URL, "confirmed");

  return {
    connection,
    async create(
      input: Omit<CreateHushLinkInput, "connection" | "signer" | "baseUrl"> & {
        signer?: LinkSigner;
        baseUrl?: string;
      }
    ): Promise<CreateHushLinkResult> {
      const signer = input.signer || config.signer;
      if (!signer) {
        throw new Error("create() requires a signer on HushClient or in call input");
      }
      return createHushLink({
        ...input,
        connection,
        signer,
        baseUrl: input.baseUrl ?? config.baseUrl,
      });
    },
    async createBatch(
      input: Omit<CreateBatchHushLinksInput, "connection" | "signer" | "baseUrl"> & {
        signer?: LinkSigner;
        baseUrl?: string;
      }
    ): Promise<CreateBatchHushLinksResult> {
      const signer = input.signer || config.signer;
      if (!signer) {
        throw new Error("createBatch() requires a signer on HushClient or in call input");
      }
      return createBatchHushLinks({
        ...input,
        connection,
        signer,
        baseUrl: input.baseUrl ?? config.baseUrl,
      });
    },
    async claim(
      input: Omit<ClaimHushLinkInput, "connection">
    ): Promise<ClaimHushLinkResult> {
      return claimHushLink({
        ...input,
        connection,
        relayerUrl: input.relayerUrl ?? config.relayerUrl,
        relayerTimeoutMs: input.relayerTimeoutMs ?? config.relayerTimeoutMs,
      });
    },
    async recall(
      input: Omit<RecallHushLinkInput, "connection" | "signer"> & {
        signer?: LinkSigner;
      }
    ): Promise<RecallBatchHushLinksResult extends never ? never : RecallHushLinkResult> {
      const signer = input.signer || config.signer;
      if (!signer) {
        throw new Error("recall() requires a signer on HushClient or in call input");
      }
      return recallHushLink({
        ...input,
        connection,
        signer,
      });
    },
    async recallBatch(
      input: Omit<RecallBatchHushLinksInput, "connection" | "signer"> & {
        signer?: LinkSigner;
      }
    ): Promise<RecallBatchHushLinksResult> {
      const signer = input.signer || config.signer;
      if (!signer) {
        throw new Error("recallBatch() requires a signer on HushClient or in call input");
      }
      return recallBatchHushLinks({
        ...input,
        connection,
        signer,
      });
    },
    async status(linkOrPda: string | PublicKey): Promise<DecodedHushLink | null> {
      if (linkOrPda instanceof PublicKey) {
        return fetchHushLink(connection, linkOrPda);
      }
      if (linkOrPda.startsWith("http://") || linkOrPda.startsWith("https://")) {
        const parsed = new URL(linkOrPda);
        const parts = parsed.pathname.split("/").filter(Boolean);
        const pdaStr = parts[parts.length - 1];
        if (!pdaStr) {
          throw new Error("Could not extract link PDA from URL");
        }
        return fetchHushLink(connection, new PublicKey(pdaStr));
      }
      return fetchHushLink(connection, new PublicKey(linkOrPda));
    },
  };
}
