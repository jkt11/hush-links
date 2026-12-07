import fs from "node:fs";
import { Keypair, Transaction } from "@solana/web3.js";
import {
  createHushClient,
  parseAssetAmount,
  type LinkSigner,
} from "@hushsend/sdk";

export interface McpServerConfig {
  rpcUrl: string;
  baseUrl: string;
  relayerUrl: string;
  maxPerLinkRaw: bigint;
  maxSessionRaw: bigint;
  signer?: LinkSigner;
}

function loadPayerKeypair(): Keypair | undefined {
  const keypairPath = process.env.HUSHSEND_PAYER_KEYPAIR_PATH?.trim();
  if (keypairPath) {
    const raw = JSON.parse(fs.readFileSync(keypairPath, "utf8")) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(raw));
  }

  const secretJson = process.env.HUSHSEND_PAYER_SECRET_JSON?.trim();
  if (secretJson) {
    const raw = JSON.parse(secretJson) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(raw));
  }

  return undefined;
}

function keypairToSigner(kp: Keypair): LinkSigner {
  return {
    publicKey: kp.publicKey,
    async signTransaction<T extends Transaction>(tx: T): Promise<T> {
      tx.partialSign(kp);
      return tx;
    },
  };
}

export function loadConfig(): McpServerConfig {
  const rpcUrl =
    process.env.SOLANA_RPC_URL?.trim() ||
    process.env.NEXT_PUBLIC_SOLANA_RPC_URL?.trim() ||
    "https://api.devnet.solana.com";

  const baseUrl =
    process.env.HUSHSEND_BASE_URL?.trim() || "https://hushsend.site";

  const relayerUrl =
    process.env.HUSHSEND_RELAYER_URL?.trim() || `${baseUrl}/api/claim`;

  const maxPerLinkUsdc = process.env.HUSHSEND_MCP_MAX_PER_LINK_USDC || "10";
  const maxSessionUsdc = process.env.HUSHSEND_MCP_MAX_SESSION_USDC || "50";

  const kp = loadPayerKeypair();

  return {
    rpcUrl,
    baseUrl,
    relayerUrl,
    maxPerLinkRaw: parseAssetAmount(maxPerLinkUsdc, "USDC"),
    maxSessionRaw: parseAssetAmount(maxSessionUsdc, "USDC"),
    signer: kp ? keypairToSigner(kp) : undefined,
  };
}

export function buildSdkClient(cfg: McpServerConfig) {
  return createHushClient({
    rpcUrl: cfg.rpcUrl,
    baseUrl: cfg.baseUrl,
    relayerUrl: cfg.relayerUrl,
    signer: cfg.signer,
  });
}
