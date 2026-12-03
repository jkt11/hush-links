import fs from "fs";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import {
  type AssetKind,
  DEVNET_USDC_MINT,
  RPC_URL,
  buildClaimSolLinkIx,
  buildClaimSplLinkIx,
  buildCreateSolLinkIx,
  buildCreateSplLinkIx,
  computeSaltedPinHash,
  deriveHushLinkPda,
  deriveTwoChannelKeypair,
  encodeTwoChannelFragment,
  fetchHushLink,
  generateLinkSecret,
  generateTwoChannelSecrets,
  keypairFromFragmentSecret,
  parseAssetAmount,
  parseTwoChannelFragment,
} from "../../src/lib/hush-links";

export interface CreateAgentLinkInput {
  amount: string;
  asset: AssetKind;
  ttlSeconds?: number;
  twoChannel?: boolean;
  pin?: string | null;
  baseUrl?: string;
  rpcUrl?: string;
  keypairPath?: string;
  secretKeyBase58?: string;
}

export interface CreateAgentLinkResult {
  claimUrl: string;
  linkPda: string;
  mode: "standard" | "two_channel";
  secretBase58?: string;
  secretA?: string;
  secretB?: string;
  asset: AssetKind;
  amount: string;
  expiresAt: number;
  signature: string;
}

export interface ClaimAgentLinkInput {
  linkPda: string;
  secretFragment: string;
  secretB?: string | null;
  recipientAddress: string;
  pin?: string | null;
  apiBaseUrl?: string;
  rpcUrl?: string;
}

export function loadAgentKeypair(opts: {
  keypairPath?: string;
  secretKeyBase58?: string;
}): Keypair {
  if (opts.secretKeyBase58?.trim()) {
    const raw = bs58.decode(opts.secretKeyBase58.trim());
    return raw.length === 32 ? Keypair.fromSeed(raw) : Keypair.fromSecretKey(raw);
  }
  const kpPath =
    opts.keypairPath ||
    process.env.AGENT_KEYPAIR_PATH ||
    process.env.RELAYER_KEYPAIR_PATH ||
    `${process.env.HOME}/.config/solana/devnet-deployer.json`;
  const arr = JSON.parse(fs.readFileSync(kpPath, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(arr));
}

export async function createAgentHushLink(
  input: CreateAgentLinkInput
): Promise<CreateAgentLinkResult> {
  const rpcUrl = input.rpcUrl || process.env.SOLANA_RPC_URL || RPC_URL;
  const baseUrl = (input.baseUrl || process.env.HUSHSEND_BASE_URL || "https://hushsend.site").replace(/\/+$/, "");
  const rawAmount = parseAssetAmount(input.amount, input.asset);
  if (rawAmount <= BigInt(0)) {
    throw new Error(`Invalid ${input.asset} amount: ${input.amount}`);
  }
  if (!input.twoChannel && input.pin && !/^\d{4}$/.test(input.pin)) {
    throw new Error("PIN must be a 4-digit code if provided.");
  }

  const maker = loadAgentKeypair(input);
  const connection = new Connection(rpcUrl, "confirmed");
  const expiresAt = Math.floor(Date.now() / 1000) + (input.ttlSeconds ?? 3600);

  let claimPubkey: PublicKey;
  let linkPda: PublicKey;
  let fragment: string;
  let secretBase58: string | undefined;
  let secretA: string | undefined;
  let secretB: string | undefined;
  let pinHash: Uint8Array | null = null;

  if (input.twoChannel) {
    const secrets = generateTwoChannelSecrets();
    const derived = await deriveTwoChannelKeypair(secrets.secretA, secrets.secretB);
    if (!derived) {
      throw new Error("Failed to derive two-channel claim keypair.");
    }
    claimPubkey = derived.claimKeypair.publicKey;
    linkPda = derived.linkPda;
    fragment = encodeTwoChannelFragment(secrets.secretA);
    secretA = secrets.secretA;
    secretB = secrets.secretB;
  } else {
    const generated = generateLinkSecret();
    claimPubkey = generated.claimKeypair.publicKey;
    linkPda = generated.linkPda;
    fragment = generated.secretBase58;
    secretBase58 = generated.secretBase58;
    pinHash = input.pin
      ? await computeSaltedPinHash(claimPubkey, input.pin)
      : null;
  }

  const ix =
    input.asset === "SOL"
      ? buildCreateSolLinkIx({
          maker: maker.publicKey,
          claimPubkey,
          amount: rawAmount,
          expiresAt,
          pinHash,
        })
      : buildCreateSplLinkIx({
          maker: maker.publicKey,
          claimPubkey,
          mint: DEVNET_USDC_MINT,
          amount: rawAmount,
          expiresAt,
          pinHash,
        });

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer: maker.publicKey,
    blockhash,
    lastValidBlockHeight,
  }).add(ix);

  tx.sign(maker);
  const signature = await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });
  await connection.confirmTransaction(signature, "confirmed");

  return {
    claimUrl: `${baseUrl}/c/${linkPda.toBase58()}#${fragment}`,
    linkPda: linkPda.toBase58(),
    mode: input.twoChannel ? "two_channel" : "standard",
    ...(secretBase58 ? { secretBase58 } : {}),
    ...(secretA ? { secretA, secretB } : {}),
    asset: input.asset,
    amount: input.amount,
    expiresAt,
    signature,
  };
}

export async function claimAgentHushLink(
  input: ClaimAgentLinkInput
): Promise<{ signature: string; explorerUrl?: string }> {
  const rpcUrl = input.rpcUrl || process.env.SOLANA_RPC_URL || RPC_URL;
  const apiBaseUrl = (input.apiBaseUrl || process.env.HUSHSEND_BASE_URL || "https://hushsend.site").replace(/\/+$/, "");

  const parsed = parseTwoChannelFragment(input.secretFragment);
  let claimKeypair: Keypair | null = null;

  if (parsed.isTwoChannel || input.secretB?.trim()) {
    if (!input.secretB?.trim()) {
      throw new Error("secretB is required to claim a two-channel Hush Link.");
    }
    const derived = await deriveTwoChannelKeypair(parsed.secretA, input.secretB.trim());
    if (!derived) {
      throw new Error("Invalid two-channel secretA or secretB.");
    }
    claimKeypair = derived.claimKeypair;
  } else {
    claimKeypair = keypairFromFragmentSecret(parsed.secretA);
  }

  if (!claimKeypair) {
    throw new Error("Invalid claim secret in link fragment.");
  }

  const pda = new PublicKey(input.linkPda);
  const recipient = new PublicKey(input.recipientAddress);
  const connection = new Connection(rpcUrl, "confirmed");

  const [expectedPda] = deriveHushLinkPda(claimKeypair.publicKey);
  if (!expectedPda.equals(pda)) {
    throw new Error("Link PDA does not match claim secret authority.");
  }

  const link = await fetchHushLink(connection, pda);
  if (!link) {
    throw new Error("Escrow link not found or already claimed/cancelled.");
  }

  const metaRes = await fetch(`${apiBaseUrl}/api/claim`, { method: "GET" });
  if (!metaRes.ok) {
    throw new Error(`Relayer metadata error (${metaRes.status})`);
  }
  const meta = (await metaRes.json()) as {
    feePayer: string;
    relayerSplFee?: string;
  };
  const relayerFeePayer = new PublicKey(meta.feePayer);

  const effectivePin = parsed.isTwoChannel ? null : (input.pin ?? null);

  const ix =
    link.asset === "SOL"
      ? buildClaimSolLinkIx({
          feePayer: relayerFeePayer,
          claimAuthority: claimKeypair.publicKey,
          maker: link.maker,
          recipient,
          pin: effectivePin,
        })
      : buildClaimSplLinkIx({
          feePayer: relayerFeePayer,
          claimAuthority: claimKeypair.publicKey,
          maker: link.maker,
          recipient,
          mint: link.mint || DEVNET_USDC_MINT,
          pin: effectivePin,
          relayerFee: meta.relayerSplFee ? BigInt(meta.relayerSplFee) : BigInt(0),
        });

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({
    feePayer: relayerFeePayer,
    blockhash,
    lastValidBlockHeight,
  }).add(ix);

  tx.partialSign(claimKeypair);

  const claimRes = await fetch(`${apiBaseUrl}/api/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      transaction: tx.serialize({ requireAllSignatures: false }).toString("base64"),
    }),
  });

  const payload = await claimRes.json();
  if (!claimRes.ok) {
    throw new Error(payload?.error || `Claim failed (${claimRes.status})`);
  }

  return {
    signature: payload.signature,
    explorerUrl: payload.explorerUrl,
  };
}

if (require.main === module) {
  const mode = process.argv[2];
  (async () => {
    if (mode === "create") {
      const asset = (process.argv[3]?.toUpperCase() === "USDC" ? "USDC" : "SOL") as AssetKind;
      const amount = process.argv[4] || (asset === "SOL" ? "0.02" : "1");
      const flag = process.argv[5] || "";
      const twoChannel = flag === "--two-channel" || flag === "2c";
      const pin = !twoChannel && flag ? flag : null;
      const res = await createAgentHushLink({ asset, amount, twoChannel, pin });
      console.log(JSON.stringify(res, null, 2));
    } else if (mode === "claim") {
      const [, , , linkPda, secretFragment, recipientAddress, extraSecret] = process.argv;
      if (!linkPda || !secretFragment || !recipientAddress) {
        console.error("Usage: create-and-claim.ts claim <linkPda> <secretFragment> <recipientPubkey> [secretB_or_pin]");
        process.exit(1);
      }
      const is2c = secretFragment.startsWith("2c.");
      const res = await claimAgentHushLink({
        linkPda,
        secretFragment,
        secretB: is2c ? extraSecret || null : null,
        pin: !is2c ? extraSecret || null : null,
        recipientAddress,
      });
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.error("Usage: create-and-claim.ts <create|claim> ...");
      process.exit(1);
    }
  })().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
