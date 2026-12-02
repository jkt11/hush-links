# HushSend AI Agent SDK Example

Headless TypeScript helpers and an MCP wrapper allowing AI agents to escrow SOL/USDC into HushSend links and claim them via the gasless relayer.

## Environment Variables
- `AGENT_KEYPAIR_PATH`: Path to Solana keypair JSON used to fund links (defaults to `RELAYER_KEYPAIR_PATH` or `~/.config/solana/devnet-deployer.json`).
- `HUSHSEND_BASE_URL`: Base app URL (defaults to `https://hushsend.site`).
- `SOLANA_RPC_URL`: Solana RPC endpoint (defaults to `https://api.devnet.solana.com`).

## Run Directly
```bash
# Create a 0.02 SOL Hush Link (valid for 1h)
bun run examples/ai-agent/create-and-claim.ts create SOL 0.02

# Claim a link into a recipient wallet
bun run examples/ai-agent/create-and-claim.ts claim <LINK_PDA> <SECRET_BASE58> <RECIPIENT_PUBKEY>

# Start MCP stdio server
bun run examples/ai-agent/mcp-tool.ts
```
