# ADR-002: Opt-In Token-2022 Confidential Balances & Escrow Lifecycle

## 1. Dual-Control Escrow: Anchor PDA + `claim_secret`
- Anchor `escrow_pda` owns the escrow Token-2022 ATA and enforces claim authorization, expiry, replay protection, and recall via `invoke_signed`.
- Escrow ElGamal/AES keys derive from `claim_secret` (held by maker for recall; delivered to recipient via URL fragment or claim code).
- Client WASM (`@solana/zk-sdk` + `@solana-program/token-2022/confidential`) builds ZK proofs while Anchor controls state transitions.

## 2. Recipient Keys, Recall & Visibility
- **Recipient Keys:** Derived from a wallet signature on `"HushSend Confidential Account v1"`. Exchange/public exits use `Withdraw` after claim.
- **Sender Recall:** Maker uses `claim_secret` to derive escrow keys, generate transfer proofs back to maker ATA, and invoke recall after expiry.
- **Public vs. Confidential:** `Deposit` and `Withdraw` expose amounts publicly; confidential transfers and claims hide amounts on-chain. Optional mint auditor key remains configurable.
