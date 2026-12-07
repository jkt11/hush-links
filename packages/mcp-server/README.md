# `@hushsend/mcp-server`

Lightweight `stdio` MCP server built on `@hushsend/sdk` so AI agents can issue and verify gasless USDC claim links on Solana with bounded spend limits.

## Tools

- `create_usdc_claim_link`: Locks USDC in a non-custodial Anchor escrow and returns a gasless claim URL (`0 SOL` required by recipient).
- `verify_claim_link`: Checks on-chain escrow state (`active_unclaimed`, `expired_recallable`, or `settled_or_not_found`) by URL or PDA without exposing secrets.
- `check_relayer_health`: Checks `/api/claim` relayer availability and fee schedule.

## Environment Variables

- `HUSHSEND_PAYER_KEYPAIR_PATH`: Path to Solana JSON keypair file used to fund escrow links (runs read-only if omitted).
- `HUSHSEND_PAYER_SECRET_JSON`: Inline JSON byte array alternative to `HUSHSEND_PAYER_KEYPAIR_PATH`.
- `HUSHSEND_MCP_MAX_PER_LINK_USDC`: Max USDC per link (default `10`).
- `HUSHSEND_MCP_MAX_SESSION_USDC`: Max cumulative USDC per rolling window (default `50`).
- `HUSHSEND_MCP_STATE_DB`: Path to SQLite WAL spend-guard DB (default `~/.hushsend/mcp-spend.sqlite`).
- `HUSHSEND_MCP_WINDOW_SECONDS`: Rolling spend-cap window in seconds (default `86400`).
- `SOLANA_RPC_URL`: Solana RPC endpoint (default `https://api.devnet.solana.com`).
- `HUSHSEND_BASE_URL`: Base URL for generated claim links (default `https://hushsend.site`).

## Build & Run

```bash
npm --workspace=@hushsend/mcp-server run build
node packages/mcp-server/dist/index.js
```
