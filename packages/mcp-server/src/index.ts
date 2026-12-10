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
import { SpendGuard } from "./spend-guard.js";

const config = loadConfig();
const client = buildSdkClient(config);
const spendGuard = new SpendGuard({
  dbPath: config.stateDbPath,
  maxPerLinkRaw: config.maxPerLinkRaw,
  maxWindowRaw: config.maxSessionRaw,
  windowSeconds: config.windowSeconds,
});

const createLinkSchema = z.object({
  amountUsdc: z
    .string()
    .regex(/^\d+(\.\d{1,6})?$/, "Must be a positive USDC decimal string (e.g. '1.50')"),
  ttlSeconds: z.number().int().min(300).max(2_592_000).optional(),
});

const verifyLinkSchema = z.object({
  linkOrPda: z.string().min(1),
});

const recallLinkSchema = z.object({
  claimUrl: z.string().url("Must be a full HushSend claim URL including the #fragment secret"),
  secretB: z.string().min(1).optional(),
});

const relayerHealthSchema = z.object({
  relayerUrl: z.string().url().optional(),
});

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

const server = new Server(
  { name: "hushsend-mcp", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "create_usdc_claim_link",
      description:
        "Create a non-custodial USDC claim link on Solana. Recipient claims with 0 SOL via the gasless relayer. Enforces SpendGuard per-link and rolling window caps.",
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
      name: "recall_claim_link",
      description:
        "Recall unclaimed escrow funds back to the configured payer signer from a HushSend claim URL.",
      inputSchema: {
        type: "object",
        properties: {
          claimUrl: {
            type: "string",
            description: "Full HushSend claim URL containing the #fragment secret",
          },
          secretB: {
            type: "string",
            description: "Optional second-channel Claim Code if the link was created in two_channel mode",
          },
        },
        required: ["claimUrl"],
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

  try {
    if (name === "create_usdc_claim_link") {
      const parsed = createLinkSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(`Invalid arguments: ${parsed.error.message}`);
      }
      if (!config.signer) {
        return toolError(
          "Payer signer not configured. Set HUSHSEND_PAYER_KEYPAIR_PATH or HUSHSEND_PAYER_SECRET_JSON."
        );
      }

      const { amountUsdc, ttlSeconds } = parsed.data;
      const rawAmount = parseAssetAmount(amountUsdc, "USDC");
      const reservation = spendGuard.reserve(rawAmount);

      try {
        const created = await client.create({
          asset: "USDC",
          amount: rawAmount,
          ttlSeconds,
          mode: "standard",
        });
        spendGuard.commit(reservation.id);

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
      } catch (err) {
        spendGuard.release(reservation.id);
        throw err;
      }
    }

    if (name === "verify_claim_link") {
      const parsed = verifyLinkSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(`Invalid arguments: ${parsed.error.message}`);
      }
      const decoded = await client.status(parsed.data.linkOrPda.trim());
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

    if (name === "recall_claim_link") {
      const parsed = recallLinkSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return toolError(`Invalid arguments: ${parsed.error.message}`);
      }
      if (!config.signer) {
        return toolError(
          "Payer signer not configured. Set HUSHSEND_PAYER_KEYPAIR_PATH or HUSHSEND_PAYER_SECRET_JSON."
        );
      }

      const recalled = await client.recall({
        claimUrl: parsed.data.claimUrl.trim(),
        secretB: parsed.data.secretB?.trim(),
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                recalled: true,
                linkPda: recalled.linkPda,
                asset: recalled.asset,
                amount: formatAssetAmount(recalled.amount, recalled.asset),
                signature: recalled.signature,
                explorerTxUrl: recalled.explorerUrl,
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
      const parsed = relayerHealthSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return toolError(`Invalid arguments: ${parsed.error.message}`);
      }
      const target = parsed.data.relayerUrl || config.relayerUrl;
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

    return toolError(`Unknown tool: ${name}`);
  } catch (err: unknown) {
    return toolError(err instanceof Error ? err.message : String(err));
  }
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
