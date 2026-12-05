import fs from "fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import {
  HushRelayerError,
  RPC_URL,
  createHushClient,
  type AssetKind,
  type LinkSigner,
} from "../../src/lib/hush-links";

export interface CreateAgentLinkInput {
  amount: string;
  asset: AssetKind;
  ttlSeconds?: number;
  twoChannel?: boolean;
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

function toLinkSigner(kp: Keypair): LinkSigner {
  return {
    publicKey: kp.publicKey,
    async signTransaction(tx) {
      tx.partialSign(kp);
      return tx;
    },
  };
}

export async function createAgentHushLink(
  input: CreateAgentLinkInput
): Promise<CreateAgentLinkResult> {
  const rpcUrl = input.rpcUrl || process.env.SOLANA_RPC_URL || RPC_URL;
  const baseUrl = (
    input.baseUrl ||
    process.env.HUSHSEND_BASE_URL ||
    "https://hushsend.site"
  ).replace(/\/+$/, "");

  const maker = loadAgentKeypair(input);
  const client = createHushClient({
    rpcUrl,
    signer: toLinkSigner(maker),
    baseUrl,
  });

  const created = await client.create({
    asset: input.asset,
    amount: input.amount,
    ttlSeconds: input.ttlSeconds ?? 3600,
    mode: input.twoChannel ? "two_channel" : "standard",
  });

  const hashIdx = created.claimUrl.indexOf("#");
  const fragment = hashIdx >= 0 ? created.claimUrl.slice(hashIdx + 1) : undefined;
  const secretA =
    created.mode === "two_channel" && fragment?.startsWith("2c.")
      ? fragment.slice(3)
      : undefined;

  return {
    claimUrl: created.claimUrl,
    linkPda: created.linkPda,
    mode: created.mode,
    ...(created.mode === "standard" && fragment ? { secretBase58: fragment } : {}),
    ...(secretA ? { secretA, secretB: created.secretB } : {}),
    asset: created.asset,
    amount: created.amount,
    expiresAt: created.expiresAt,
    signature: created.signature,
  };
}

export async function claimAgentHushLink(
  input: ClaimAgentLinkInput
): Promise<{ signature: string; explorerUrl?: string }> {
  const rpcUrl = input.rpcUrl || process.env.SOLANA_RPC_URL || RPC_URL;
  const apiBaseUrl = (
    input.apiBaseUrl ||
    process.env.HUSHSEND_BASE_URL ||
    "https://hushsend.site"
  ).replace(/\/+$/, "");

  const cleanFragment = input.secretFragment.trim().replace(/^#/, "");
  if (!cleanFragment) {
    throw new Error("Invalid claim secret in link fragment.");
  }

  const pda = new PublicKey(input.linkPda);
  const recipient = new PublicKey(input.recipientAddress);
  const claimUrl = `${apiBaseUrl}/c/${pda.toBase58()}#${cleanFragment}`;

  const client = createHushClient({
    rpcUrl,
    relayerUrl: `${apiBaseUrl}/api/claim`,
    baseUrl: apiBaseUrl,
  });

  try {
    const claimed = await client.claim({
      claimUrl,
      recipient,
      ...(input.secretB?.trim() ? { secretB: input.secretB.trim() } : {}),
    });
    return {
      signature: claimed.signature,
      explorerUrl: claimed.explorerUrl,
    };
  } catch (err) {
    if (err instanceof HushRelayerError) {
      throw new Error(
        `Relayer failed [${err.code}] (status=${err.status ?? "n/a"}): ${err.message}`
      );
    }
    throw err;
  }
}

if (require.main === module) {
  const mode = process.argv[2];
  (async () => {
    if (mode === "create") {
      const asset = (
        process.argv[3]?.toUpperCase() === "USDC" ? "USDC" : "SOL"
      ) as AssetKind;
      const amount = process.argv[4] || (asset === "SOL" ? "0.02" : "1");
      const flag = process.argv[5] || "";
      const twoChannel = flag === "--two-channel" || flag === "2c";
      const res = await createAgentHushLink({ asset, amount, twoChannel });
      console.log(JSON.stringify(res, null, 2));
    } else if (mode === "claim") {
      const [, , , linkPda, secretFragment, recipientAddress, extraSecret] =
        process.argv;
      if (!linkPda || !secretFragment || !recipientAddress) {
        console.error(
          "Usage: create-and-claim.ts claim <linkPda> <secretFragment> <recipientPubkey> [secretB]"
        );
        process.exit(1);
      }
      const is2c = secretFragment.startsWith("2c.");
      const res = await claimAgentHushLink({
        linkPda,
        secretFragment,
        secretB: is2c ? extraSecret || null : null,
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
