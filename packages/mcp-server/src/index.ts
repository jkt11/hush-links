import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  formatAssetAmount,
  getClusterLabel,
  getExplorerAddressUrl,
  getExplorerTxUrl,
  parseAssetAmount,
} from "@hushsend/sdk";
import { buildSdkClient, loadConfig } from "./config.js";

const config = loadConfig();
const client = buildSdkClient(config);
let sessionSpentRaw = 0n;

const createLinkSchema = z.object({
  amountUsdc: z
    .string()
    .regex(/^\d+(\.\d{1,6})?$/, "Must be a positive USDC decimal string (e.g. '1.50')"),
  ttlSeconds: z.number().int().min(300).max(2_592_000).optional(),
});

const verifyLinkSchema = z.object({
  linkOrPda: z.string().min(1),
});

const relayerHealthSchema = z.object({
  relayerUrl: z.string().url().optional(),
});

const server = new Server(
  { name: "hushsend-mcp", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "create_usdc_claim_link",
      description:
        "Create a non-custodial USDC claim link on Solana. Recipient claims with 0 SOL via the gasless relayer.",
      inputSchema: {
        type: "object",
        properties: {
          amountUsdc: {
            type: "string",
            description: "Positive USDC decimal string up to 6 decimals (e.g. '1.50')",
          },
          ttlSeconds: {
            type: "number",
            description: "Optional expiry TTL in seconds (300 to 2592000)",
          },
        },
        required: ["amountUsdc"],
      },
    },
    {
      name: "verify_claim_link",
      description:
        "Verify on-chain escrow status of a HushSend claim URL or base58 link PDA without exposing secrets.",
      inputSchema: {
        type: "object",
        properties: {
          linkOrPda: {
            type: "string",
            description: "Full HushSend claim URL or base58 link PDA",
          },
        },
        required: ["linkOrPda"],
      },
    },
    {
      name: "check_relayer_health",
      description: "Check HushSend gasless claim relayer availability and fee schedule.",
      inputSchema: {
        type: "object",
        properties: {
          relayerUrl: {
            type: "string",
            description: "Optional override relayer endpoint URL",
          },
        },
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: rawArgs } = request.params;

  if (name === "create_usdc_claim_link") {
    const { amountUsdc, ttlSeconds } = createLinkSchema.parse(rawArgs);
    if (!config.signer) {
      throw new Error(
        "Payer signer not configured. Set HUSHSEND_PAYER_KEYPAIR_PATH or HUSHSEND_PAYER_SECRET_JSON."
      );
    }

    const rawAmount = parseAssetAmount(amountUsdc, "USDC");
    if (rawAmount <= 0n) {
      throw new Error("amountUsdc must be greater than 0");
    }
    if (rawAmount > config.maxPerLinkRaw) {
      throw new Error(
        `Requested ${amountUsdc} USDC exceeds per-link cap (${formatAssetAmount(config.maxPerLinkRaw, "USDC")} USDC)`
      );
    }
    if (sessionSpentRaw + rawAmount > config.maxSessionRaw) {
      throw new Error(
        `Session spend cap (${formatAssetAmount(config.maxSessionRaw, "USDC")} USDC) would be exceeded`
      );
    }

    const created = await client.create({
      asset: "USDC",
      amount: rawAmount,
      ttlSeconds,
      mode: "standard",
    });

    sessionSpentRaw += rawAmount;

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              claimUrl: created.claimUrl,
              linkPda: created.linkPda,
              amountUsdc: formatAssetAmount(rawAmount, "USDC"),
              expiresAt: created.expiresAt,
              signature: created.signature,
              explorerTxUrl: getExplorerTxUrl(created.signature),
              cluster: getClusterLabel(),
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === "verify_claim_link") {
    const { linkOrPda } = verifyLinkSchema.parse(rawArgs);
    const decoded = await client.status(linkOrPda.trim());
    if (!decoded) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { status: "settled_or_not_found", cluster: getClusterLabel() },
              null,
              2
            ),
          },
        ],
      };
    }

    const pdaBase58 = decoded.pda.toBase58();
    const nowSec = Math.floor(Date.now() / 1000);
    const isExpired = decoded.expiresAt > 0 && nowSec >= decoded.expiresAt;

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              status: isExpired ? "expired_recallable" : "active_unclaimed",
              linkPda: pdaBase58,
              asset: decoded.asset,
              amount: formatAssetAmount(decoded.amount, decoded.asset),
              maker: decoded.maker.toBase58(),
              expiresAt: decoded.expiresAt,
              explorerAddressUrl: getExplorerAddressUrl(pdaBase58),
              cluster: getClusterLabel(),
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (name === "check_relayer_health") {
    const { relayerUrl } = relayerHealthSchema.parse(rawArgs ?? {});
    const target = relayerUrl || config.relayerUrl;
    const res = await fetch(target, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    const body = await res.json().catch(() => ({}));

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              relayerUrl: target,
              httpStatus: res.status,
              healthy: res.ok,
              details: body,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[hushsend-mcp] ready on stdio (cluster=${getClusterLabel()}, signer=${config.signer ? config.signer.publicKey.toBase58() : "read-only"})`
  );
}

main().catch((err) => {
  console.error("[hushsend-mcp] fatal:", err);
  process.exit(1);
});
