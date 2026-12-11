import { Connection, PublicKey } from "@solana/web3.js";
import {
  LazorKitClient,
  PROGRAM_ID_DEVNET,
  PROGRAM_ID_MAINNET,
  Secp256r1Signer,
  createTaggedOwnershipChallenge,
  resolvePasskeyPublicKey,
  type PasskeyWalletCandidate,
  type WalletFacts,
  type OwnershipProof,
  type SessionAction,
} from "@lazorkit/sdk-legacy";

const STORAGE_SEED_KEY = "hush_lk2_user_seed_b64";
const STORAGE_CRED_ID_KEY = "hush_lk2_cred_id_b64";

export function resolveLazorKitV2ProgramId(): PublicKey {
  if (process.env.NEXT_PUBLIC_LAZORKIT_V2_PROGRAM_ID) {
    return new PublicKey(process.env.NEXT_PUBLIC_LAZORKIT_V2_PROGRAM_ID);
  }
  const cluster = (process.env.NEXT_PUBLIC_SOLANA_CLUSTER || "devnet").toLowerCase();
  if (cluster === "mainnet" || cluster === "mainnet-beta") {
    return PROGRAM_ID_MAINNET;
  }
  return PROGRAM_ID_DEVNET;
}

export function createLazorKitV2Client(
  connection: Connection,
  programId: PublicKey = resolveLazorKitV2ProgramId()
): LazorKitClient {
  return new LazorKitClient(connection, programId);
}

export function deriveVaultFromSeed(
  client: LazorKitClient,
  userSeed: Uint8Array
): { walletPda: PublicKey; vaultPda: PublicKey } {
  const [walletPda] = client.findWallet(userSeed);
  const [vaultPda] = client.findVault(walletPda);
  return { walletPda, vaultPda };
}

export function getOrCreateLocalUserSeed(): Uint8Array {
  if (typeof window === "undefined") {
    const seed = new Uint8Array(32);
    crypto.getRandomValues(seed);
    return seed;
  }
  const existing = window.localStorage.getItem(STORAGE_SEED_KEY);
  if (existing) {
    const raw = Uint8Array.from(atob(existing), (c) => c.charCodeAt(0));
    if (raw.length === 32) return raw;
  }
  const seed = new Uint8Array(32);
  crypto.getRandomValues(seed);
  window.localStorage.setItem(
    STORAGE_SEED_KEY,
    btoa(String.fromCharCode(...seed))
  );
  return seed;
}

async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return new Uint8Array(digest);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export interface EnrolledPasskey {
  rpId: string;
  credentialId: Uint8Array;
  credentialIdHash: Uint8Array;
  compressedPubkey: Uint8Array;
}

/**
 * Registers a WebAuthn P-256 passkey and resolves its 33-byte compressed key
 * via two fresh assertions over separate tagged challenges.
 */
export async function enrollBrowserPasskey(
  rpId: string = typeof window !== "undefined" ? window.location.hostname : "localhost",
  displayName: string = "HushSend Vault"
): Promise<EnrolledPasskey> {
  if (typeof window === "undefined" || !window.navigator?.credentials) {
    throw new Error("WebAuthn passkeys require a browser context with navigator.credentials.");
  }

  const userId = new Uint8Array(16);
  crypto.getRandomValues(userId);

  const created = (await navigator.credentials.create({
    publicKey: {
      rp: { name: "HushSend", id: rpId },
      user: {
        id: toArrayBuffer(userId),
        name: displayName,
        displayName,
      },
      challenge: toArrayBuffer(createTaggedOwnershipChallenge()),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: {
        userVerification: "preferred",
        residentKey: "preferred",
      },
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;

  if (!created) {
    throw new Error("Passkey creation was cancelled or not supported.");
  }

  const rawId = new Uint8Array(created.rawId);
  const proofs: OwnershipProof[] = [];

  for (let i = 0; i < 2; i++) {
    const challenge = createTaggedOwnershipChallenge();
    const assertion = (await navigator.credentials.get({
      publicKey: {
        rpId,
        challenge: toArrayBuffer(challenge),
        allowCredentials: [{ type: "public-key", id: toArrayBuffer(rawId) }],
        userVerification: "preferred",
        timeout: 60_000,
      },
    })) as PublicKeyCredential | null;

    if (!assertion) {
      throw new Error("Passkey verification assertion was cancelled.");
    }

    const assertionRawId = new Uint8Array(assertion.rawId);
    if (
      assertionRawId.length !== rawId.length ||
      assertionRawId.some((b, idx) => b !== rawId[idx])
    ) {
      throw new Error("Passkey credential ID mismatch across verification assertions.");
    }

    const resp = assertion.response as AuthenticatorAssertionResponse;
    proofs.push({
      challenge,
      signature: new Uint8Array(resp.signature),
      authenticatorData: new Uint8Array(resp.authenticatorData),
      clientDataJson: new Uint8Array(resp.clientDataJSON),
    });
  }

  const compressedPubkey = resolvePasskeyPublicKey(proofs, rpId);
  if (!compressedPubkey) {
    throw new Error("Could not resolve compressed P-256 public key from passkey assertions.");
  }

  const credentialIdHash = await sha256Bytes(rawId);
  window.localStorage.setItem(
    STORAGE_CRED_ID_KEY,
    btoa(String.fromCharCode(...rawId))
  );

  return {
    rpId,
    credentialId: rawId,
    credentialIdHash,
    compressedPubkey,
  };
}

export function createBrowserSecp256r1Signer(params: {
  rpId: string;
  credentialId: Uint8Array;
  credentialIdHash: Uint8Array;
  compressedPubkey: Uint8Array;
}): Secp256r1Signer {
  return {
    rpId: params.rpId,
    credentialIdHash: params.credentialIdHash,
    publicKeyBytes: params.compressedPubkey,
    async sign(challenge: Uint8Array) {
      const assertion = (await navigator.credentials.get({
        publicKey: {
          rpId: params.rpId,
          challenge: toArrayBuffer(challenge),
          allowCredentials: [
            { type: "public-key", id: toArrayBuffer(params.credentialId) },
          ],
          userVerification: "preferred",
          timeout: 60_000,
        },
      })) as PublicKeyCredential | null;

      if (!assertion) {
        throw new Error("Passkey signing prompt was cancelled.");
      }

      const resp = assertion.response as AuthenticatorAssertionResponse;
      const clientDataJson = new Uint8Array(resp.clientDataJSON);
      const clientDataJsonHash = await sha256Bytes(clientDataJson);

      return {
        signature: new Uint8Array(resp.signature),
        authenticatorData: new Uint8Array(resp.authenticatorData),
        clientDataJsonHash,
        clientDataJson,
      };
    },
  };
}

/**
 * Prompts a passkey assertion to discover and verify owned LazorKit V2 wallets
 * (and check whether any wallet is controlled alone vs needs confirmation).
 */
export async function discoverOwnPasskeyWallet(params: {
  client: LazorKitClient;
  rpId?: string;
  credentialId?: Uint8Array;
  watchMints?: (PublicKey | string)[];
}): Promise<{
  credentialId: Uint8Array;
  credentialIdHash: Uint8Array;
  adopted: WalletFacts | null;
  needsConfirmation: WalletFacts[];
  unproven: number;
}> {
  if (typeof window === "undefined" || !window.navigator?.credentials) {
    throw new Error("WebAuthn passkeys require a browser context.");
  }

  const rpId = params.rpId ?? window.location.hostname;
  const challenge = createTaggedOwnershipChallenge();
  const assertion = (await navigator.credentials.get({
    publicKey: {
      rpId,
      challenge: toArrayBuffer(challenge),
      ...(params.credentialId
        ? { allowCredentials: [{ type: "public-key", id: toArrayBuffer(params.credentialId) }] }
        : {}),
      userVerification: "preferred",
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;

  if (!assertion) {
    throw new Error("Passkey discovery prompt was cancelled.");
  }

  const rawId = new Uint8Array(assertion.rawId);
  const credentialIdHash = await sha256Bytes(rawId);
  const resp = assertion.response as AuthenticatorAssertionResponse;

  const result = await params.client.findOwnPasskeyWallet({
    credentialIdHash,
    rpId,
    proof: {
      challenge,
      signature: new Uint8Array(resp.signature),
      authenticatorData: new Uint8Array(resp.authenticatorData),
      clientDataJson: new Uint8Array(resp.clientDataJSON),
    },
    watchMints: params.watchMints,
  });

  return {
    credentialId: rawId,
    credentialIdHash,
    adopted: result.adopt,
    needsConfirmation: result.needsConfirmation,
    unproven: result.unproven,
  };
}

export type { SessionAction, WalletFacts, PasskeyWalletCandidate };

export async function buildAddBackupPasskeyAuthorityTx(params: {
  client: LazorKitClient;
  feePayer: PublicKey;
  walletPda: PublicKey;
  adminSigner: Parameters<LazorKitClient["addAuthority"]>[0]["adminSigner"];
  backupPasskey: EnrolledPasskey;
  role?: number;
}) {
  return params.client.addAuthority({
    payer: params.feePayer,
    walletPda: params.walletPda,
    adminSigner: params.adminSigner,
    newAuthority: {
      type: "secp256r1",
      credentialIdHash: params.backupPasskey.credentialIdHash,
      compressedPubkey: params.backupPasskey.compressedPubkey,
      rpId: params.backupPasskey.rpId,
    },
    role: params.role ?? 1,
  });
}

import {
  Keypair,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  Actions,
  secp256r1,
  session as sessionSigner,
} from "@lazorkit/sdk-legacy";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";

const STORAGE_PASSKEY_META_KEY = "hush_lk2_passkey_meta_v1";
const STORAGE_SESSION_KEY = "hush_lk2_session_v1";

export interface StoredPasskeyMeta {
  rpId: string;
  credentialIdB64: string;
  credentialIdHashHex: string;
  compressedPubkeyHex: string;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, "");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function b64ToBytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function saveEnrolledPasskey(passkey: EnrolledPasskey): StoredPasskeyMeta {
  const meta: StoredPasskeyMeta = {
    rpId: passkey.rpId,
    credentialIdB64: bytesToB64(passkey.credentialId),
    credentialIdHashHex: bytesToHex(passkey.credentialIdHash),
    compressedPubkeyHex: bytesToHex(passkey.compressedPubkey),
  };
  if (typeof window !== "undefined") {
    window.localStorage.setItem(STORAGE_PASSKEY_META_KEY, JSON.stringify(meta));
    window.localStorage.setItem(STORAGE_CRED_ID_KEY, meta.credentialIdB64);
  }
  return meta;
}

export function loadStoredPasskey(): {
  rpId: string;
  credentialId: Uint8Array;
  credentialIdHash: Uint8Array;
  compressedPubkey: Uint8Array;
} | null {
  if (typeof window === "undefined") return null;
  const raw = window.localStorage.getItem(STORAGE_PASSKEY_META_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredPasskeyMeta;
    if (!parsed.rpId || !parsed.credentialIdB64 || !parsed.credentialIdHashHex || !parsed.compressedPubkeyHex) {
      return null;
    }
    return {
      rpId: parsed.rpId,
      credentialId: b64ToBytes(parsed.credentialIdB64),
      credentialIdHash: hexToBytes(parsed.credentialIdHashHex),
      compressedPubkey: hexToBytes(parsed.compressedPubkeyHex),
    };
  } catch {
    return null;
  }
}

export async function getSponsorRelayerInfo(): Promise<{
  available: boolean;
  feePayer: PublicKey;
}> {
  const res = await fetch("/api/wallet/sponsor", { cache: "no-store" });
  const data = await res.json();
  if (!res.ok || !data.feePayer) {
    throw new Error(data.error || "Wallet sponsorship relayer unavailable.");
  }
  return {
    available: Boolean(data.available),
    feePayer: new PublicKey(data.feePayer),
  };
}

export async function sponsorAndSubmitLazorKitTx(params: {
  client: LazorKitClient;
  instructions: TransactionInstruction[];
  extraSigners?: Keypair[];
}): Promise<{ signature: string; explorerUrl?: string }> {
  const { available, feePayer } = await getSponsorRelayerInfo();
  if (!available) {
    throw new Error("Wallet sponsorship relayer is currently out of budget or offline.");
  }

  const { blockhash, lastValidBlockHeight } =
    await params.client.connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer,
    blockhash,
    lastValidBlockHeight,
  }).add(...params.instructions);

  if (params.extraSigners && params.extraSigners.length > 0) {
    tx.partialSign(...params.extraSigners);
  }

  const serialized = tx
    .serialize({ requireAllSignatures: false, verifySignatures: false })
    .toString("base64");

  const res = await fetch("/api/wallet/sponsor", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ transaction: serialized }),
  });
  const json = await res.json();
  if (!res.ok || !json.signature) {
    throw new Error(json.error || "Failed to sponsor LazorKit transaction.");
  }
  return { signature: json.signature as string, explorerUrl: json.explorerUrl as string | undefined };
}

export async function ensurePasskeyWalletInitialized(params: {
  client: LazorKitClient;
  userSeed: Uint8Array;
  passkey: {
    rpId: string;
    credentialId: Uint8Array;
    credentialIdHash: Uint8Array;
    compressedPubkey: Uint8Array;
  };
}): Promise<{
  walletPda: PublicKey;
  vaultPda: PublicKey;
  alreadyInitialized: boolean;
  signature?: string;
}> {
  const { walletPda, vaultPda } = deriveVaultFromSeed(params.client, params.userSeed);
  const existing = await params.client.connection.getAccountInfo(walletPda, "confirmed");
  if (existing) {
    return { walletPda, vaultPda, alreadyInitialized: true };
  }

  const { feePayer } = await getSponsorRelayerInfo();
  const created = await params.client.createWallet({
    payer: feePayer,
    userSeed: params.userSeed,
    owner: {
      type: "secp256r1",
      credentialIdHash: params.passkey.credentialIdHash,
      compressedPubkey: params.passkey.compressedPubkey,
      rpId: params.passkey.rpId,
    },
  });

  const { signature } = await sponsorAndSubmitLazorKitTx({
    client: params.client,
    instructions: created.instructions,
  });

  return {
    walletPda: created.walletPda,
    vaultPda: created.vaultPda,
    alreadyInitialized: false,
    signature,
  };
}

interface PersistedSession {
  walletPda: string;
  assetKey: string;
  sessionPda: string;
  secretKeyB64: string;
  expiresAtSec: number;
}

function loadOrCreateSessionKeypair(walletPdaBase58: string, assetKey: string, nowSec: number): {
  keypair: Keypair;
  sessionPda: PublicKey | null;
  reusable: boolean;
} {
  if (typeof window !== "undefined") {
    const raw = window.localStorage.getItem(STORAGE_SESSION_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as PersistedSession;
        if (
          parsed.walletPda === walletPdaBase58 &&
          parsed.assetKey === assetKey &&
          parsed.expiresAtSec - nowSec > 60
        ) {
          return {
            keypair: Keypair.fromSecretKey(b64ToBytes(parsed.secretKeyB64)),
            sessionPda: new PublicKey(parsed.sessionPda),
            reusable: true,
          };
        }
      } catch {
        // rotate invalid session entry
      }
    }
  }
  return { keypair: Keypair.generate(), sessionPda: null, reusable: false };
}

function savePersistedSession(entry: PersistedSession): void {
  if (typeof window !== "undefined") {
    window.localStorage.setItem(STORAGE_SESSION_KEY, JSON.stringify(entry));
  }
}

export async function executeVaultTransferWithSession(params: {
  client: LazorKitClient;
  userSeed: Uint8Array;
  passkey: {
    rpId: string;
    credentialId: Uint8Array;
    credentialIdHash: Uint8Array;
    compressedPubkey: Uint8Array;
  };
  asset: "SOL" | "USDC";
  mint?: PublicKey;
  decimals: number;
  destination: PublicKey;
  amountRaw: bigint;
}): Promise<{
  sessionSignature?: string;
  executeSignature: string;
}> {
  const walletInit = await ensurePasskeyWalletInitialized({
    client: params.client,
    userSeed: params.userSeed,
    passkey: params.passkey,
  });

  const { walletPda, vaultPda } = walletInit;
  const assetKey = params.asset === "SOL" ? "SOL" : (params.mint?.toBase58() ?? "USDC");
  const { unixTimestamp } = await params.client.getClusterTime();
  const nowSec = Number(unixTimestamp);
  const ttlSec = 3600;
  const expiresAt = unixTimestamp + BigInt(ttlSec);

  const cached = loadOrCreateSessionKeypair(walletPda.toBase58(), assetKey, nowSec);
  let sessionKeypair = cached.keypair;
  let sessionPda = cached.sessionPda;
  let sessionSignature: string | undefined;

  if (!cached.reusable || !sessionPda) {
    sessionKeypair = Keypair.generate();
    const { feePayer } = await getSponsorRelayerInfo();
    const signer = createBrowserSecp256r1Signer(params.passkey);
    const createdSession = await params.client.createSession({
      payer: feePayer,
      walletPda,
      adminSigner: secp256r1(signer),
      sessionKey: sessionKeypair.publicKey,
      expiresAt,
      actions:
        params.asset === "SOL"
          ? [Actions.solLimit(params.amountRaw, expiresAt)]
          : [
              Actions.tokenLimit({
                mint: params.mint!,
                remaining: params.amountRaw,
                expiresAt,
              }),
            ],
    });

    const sponsoredSession = await sponsorAndSubmitLazorKitTx({
      client: params.client,
      instructions: createdSession.instructions,
    });
    sessionSignature = sponsoredSession.signature;
    sessionPda = createdSession.sessionPda;

    savePersistedSession({
      walletPda: walletPda.toBase58(),
      assetKey,
      sessionPda: sessionPda.toBase58(),
      secretKeyB64: bytesToB64(sessionKeypair.secretKey),
      expiresAtSec: nowSec + ttlSec,
    });
  }

  const transferIxs: TransactionInstruction[] = [];
  if (params.asset === "SOL") {
    transferIxs.push(
      SystemProgram.transfer({
        fromPubkey: vaultPda,
        toPubkey: params.destination,
        lamports: params.amountRaw,
      })
    );
  } else {
    const mint = params.mint!;
    const sourceAta = getAssociatedTokenAddressSync(mint, vaultPda, true);
    const destAta = getAssociatedTokenAddressSync(mint, params.destination, true);
    const { feePayer } = await getSponsorRelayerInfo();
    transferIxs.push(
      createAssociatedTokenAccountIdempotentInstruction(
        feePayer,
        destAta,
        params.destination,
        mint
      ),
      createTransferCheckedInstruction(
        sourceAta,
        mint,
        destAta,
        vaultPda,
        params.amountRaw,
        params.decimals
      )
    );
  }

  const { feePayer } = await getSponsorRelayerInfo();
  const execBuilt = await params.client.execute({
    payer: feePayer,
    walletPda,
    signer: sessionSigner(sessionPda, sessionKeypair.publicKey),
    instructions: transferIxs,
  });

  const sponsoredExec = await sponsorAndSubmitLazorKitTx({
    client: params.client,
    instructions: execBuilt.instructions,
    extraSigners: [sessionKeypair],
  });

  return {
    sessionSignature,
    executeSignature: sponsoredExec.signature,
  };
}
