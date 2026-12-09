#!/usr/bin/env bash
set -euo pipefail

RPC="${SOLANA_RPC_URL:-https://devnet.helius-rpc.com/?api-key=74ebb17b-c9c7-41d0-9ca4-d128541ef148}"
TOOLCHAIN_BIN="/home/jkt/.local/share/solana/install/releases/stable-1def29ed73e3b6ab84dae0a0df02658b412ae67a/solana-release/bin"
ROOT_DIR="/home/jkt/apps/veil/contracts"
MANIFEST="$ROOT_DIR/programs/hush_links/Cargo.toml"
SO_PATH="$ROOT_DIR/target/deploy/hush_links.so"
KP_PATH="$ROOT_DIR/target/deploy/hush_links-keypair.json"

echo "[1/3] Closing any leftover deploy buffers..."
"$TOOLCHAIN_BIN/solana" program close --buffers --url "$RPC" || true

echo "[2/3] Building hush_links.so..."
"$TOOLCHAIN_BIN/cargo-build-sbf" --manifest-path "$MANIFEST"

echo "[3/3] Deploying hush_links.so to Devnet..."
"$TOOLCHAIN_BIN/solana" program deploy "$SO_PATH" \
  --program-id "$KP_PATH" \
  --url "$RPC"
