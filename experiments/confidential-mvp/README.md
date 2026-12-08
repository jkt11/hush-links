# Token-2022 Confidential Balances MVP (`ADR-002`)

Isolated prototype validating Token-2022 Confidential Balances (`@solana/kit` + `@solana-program/token-2022/confidential` + `@solana/zk-sdk`) for HushSend without modifying `contracts/programs/hush_links`.

## Validated Devnet Run

- **Mint:** `3eD8dReDebqy2wKBoeEEuYyEi8xY63HBYpijtYdP2ntf`
- **Maker / Sponsor:** `7h5NXsyuvGGYA43X64hddfAxhBFCrxmEgjxHGBpDE8hP`
- **Escrow Authority:** `5s1qdJePfvCCWAJrsxhJs3iYzcTBvhNQLSGDzwBe82dL@
- **0-SOL Recipient:** `AzEKrgRAFvGfCp7L8zA2N4Xdj7P12wM7QV9MPPCn3tJr`

## Run

```bash
cd experiments/confidential-mvp && npm install && npm run typecheck
MAKER_KEYPAIR_PATH=~/.config/solana/devnet-deployer.json npm run demo
```
