import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { claimAgentHushLink, createAgentHushLink } from "./create-and-claim";

const server = new McpServer({
  name: "hushsend-agent-wallet",
  version: "0.2.0",
});

server.registerTool(
  "create_hush_link",
  {
    description:
      "Create a non-custodial Solana HushSend escrow link (SOL or USDC) using Standard or Two-Channel (HKDF-SHA256) split-secret protection.",
    inputSchema: {
      asset: z.enum(["SOL", "USDC"]).describe("Token asset to escrow"),
      amount: z.string().describe("Human-readable token amount, e.g. 0.05 for SOL or 5 for USDC"),
      ttlSeconds: z.number().int().positive().max(86400 * 30).optional().describe("Expiration in seconds (default 3600)"),
      twoChannel: z.boolean().optional().describe("Use Two-Channel HKDF-SHA256 split secrets (Secret A in URL fragment, Secret B sent separately)"),
      pin: z.string().regex(/^\d{4}$/).optional().describe("Optional legacy 4-digit release PIN for standard links"),
    },
  },
  async ({ asset, amount, ttlSeconds, twoChannel, pin }) => {
    const result = await createAgentHushLink({
      asset,
      amount,
      ttlSeconds,
      twoChannel: twoChannel ?? false,
      pin: pin ?? null,
    });
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  }
);

server.registerTool(
  "claim_hush_link",
  {
    description:
      "Sweep a HushSend claim link into a recipient Solana wallet using HushSend gasless relayer.",
    inputSchema: {
      linkPda: z.string().describe("Escrow PDA public key from /c/<pda>"),
      secretFragment: z.string().optional().describe("URL fragment secret (Base58 for standard links or 2c.<secretA> for two-channel links)"),
      secretBase58: z.string().optional().describe("Legacy alias for secretFragment"),
      secretB: z.string().optional().describe("Second-channel unlock code (Secret B) for two-channel links"),
      recipientAddress: z.string().describe("Destination Solana wallet public key"),
      pin: z.string().regex(/^\d{4}$/).optional().describe("4-digit PIN if claiming a legacy PIN-protected link"),
    },
  },
  async ({ linkPda, secretFragment, secretBase58, secretB, recipientAddress, pin }) => {
    const fragment = secretFragment || secretBase58;
    if (!fragment) {
      throw new Error("Provide secretFragment (or secretBase58) to claim the link.");
    }
    const result = await claimAgentHushLink({
      linkPda,
      secretFragment: fragment,
      secretB: secretB ?? null,
      recipientAddress,
      pin: pin ?? null,
    });
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("MCP server error:", err);
  process.exit(1);
});
