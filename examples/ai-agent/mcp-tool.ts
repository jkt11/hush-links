import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { claimAgentHushLink, createAgentHushLink } from "./create-and-claim";

const server = new McpServer({
  name: "hushsend-agent-wallet",
  version: "0.1.0",
});

server.registerTool(
  "create_hush_link",
  {
    description:
      "Create a non-custodial Solana HushSend escrow link (SOL or USDC) with optional expiry TTL and 4-digit PIN.",
    inputSchema: {
      asset: z.enum(["SOL", "USDC"]).describe("Token asset to escrow"),
      amount: z.string().describe("Human-readable token amount, e.g. 0.05 for SOL or 5 for USDC"),
      ttlSeconds: z.number().int().positive().max(86400 * 30).optional().describe("Expiration in seconds (default 3600)"),
      pin: z.string().regex(/^\d{4}$/).optional().describe("Optional 4-digit release PIN"),
    },
  },
  async ({ asset, amount, ttlSeconds, pin }) => {
    const result = await createAgentHushLink({ asset, amount, ttlSeconds, pin: pin ?? null });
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
      secretBase58: z.string().describe("Base58 secret from URL fragment #secret"),
      recipientAddress: z.string().describe("Destination Solana wallet public key"),
      pin: z.string().regex(/^\d{4}$/).optional().describe("4-digit PIN if the link is PIN-protected"),
    },
  },
  async ({ linkPda, secretBase58, recipientAddress, pin }) => {
    const result = await claimAgentHushLink({
      linkPda,
      secretBase58,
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
