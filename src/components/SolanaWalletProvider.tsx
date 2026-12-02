"use client";

import React, { useMemo } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import {
  SolanaMobileWalletAdapter,
  createDefaultAddressSelector,
  createDefaultAuthorizationResultCache,
  createDefaultWalletNotFoundHandler,
} from "@solana-mobile/wallet-adapter-mobile";
import "@solana/wallet-adapter-react-ui/styles.css";
import { RPC_URL } from "@/lib/hush-links";

export function SolanaWalletProvider({ children }: { children: React.ReactNode }) {
  const rawCluster = (process.env.NEXT_PUBLIC_SOLANA_CLUSTER || "devnet").toLowerCase();
  const chain =
    rawCluster === "mainnet" || rawCluster === "mainnet-beta" || rawCluster === "solana:mainnet"
      ? "solana:mainnet"
      : rawCluster === "testnet" || rawCluster === "solana:testnet"
      ? "solana:testnet"
      : "solana:devnet";

  const wallets = useMemo(
    () => [
      new SolanaMobileWalletAdapter({
        addressSelector: createDefaultAddressSelector(),
        appIdentity: {
          name: "HushSend",
          uri: "https://hushsend.site",
          icon: "/icon.svg",
        },
        authorizationResultCache: createDefaultAuthorizationResultCache(),
        chain,
        onWalletNotFound: createDefaultWalletNotFoundHandler(),
      }),
    ],
    [chain]
  );

  const handleWalletError = (err: unknown) => {
    try {
      window.localStorage.removeItem("SolanaMobileWalletAdapterDefaultAuthorizationCache");
    } catch {}
    console.error("[WalletProvider]", err);
  };

  return (
    <ConnectionProvider endpoint={RPC_URL}>
      <WalletProvider wallets={wallets} autoConnect={false} onError={handleWalletError}>
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
