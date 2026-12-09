"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "next/navigation";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import bs58 from "bs58";
import {
  ArrowUpRight, Building2, Check, Copy, CreditCard, ExternalLink,
  KeyRound, Lock, RefreshCw, ShieldCheck, Smartphone, Wallet,
} from "lucide-react";
import {
  DEVNET_USDC_MINT, DecodedHushLink, RPC_URL, buildClaimSolLinkIx, buildClaimSplLinkIx,
  calculateProtocolFee, deriveTwoChannelKeypair, fetchHushLink, formatAssetAmount,
  getOrCreateInstantWallet, keypairFromFragmentSecret, parseAssetAmount,
  parseTwoChannelFragment,
} from "@/lib/hush-links";
import { getClusterLabel, getExplorerTxUrl } from "@/lib/hush-links";
import { isValidSolanaAddress } from "@/lib/solana";
import {
  PreparedConfidentialPayload,
  runConfidentialClaimFlow,
} from "@/lib/confidential-client";

type Avenue = "instant" | "wallet" | "exchange" | "fiat";

export default function ClaimPage() {
  const params = useParams<{ id: string }>();
  const [linkData, setLinkData] = useState<DecodedHushLink | null>(null);
  const [loading, setLoading] = useState(true);
  const [secretStr, setSecretStr] = useState("");
  const [isTwoChannel, setIsTwoChannel] = useState(false);
  const [secretB, setSecretB] = useState("");
  const [avenue, setAvenue] = useState<Avenue>("instant");
  const [customAddress, setCustomAddress] = useState("");
  const [exchangeName, setExchangeName] = useState("Binance");
  const [claiming, setClaiming] = useState(false);
  const [confStage, setConfStage] = useState<"idle" | "claiming" | "applying_pending" | "completed">("idle");
  const [confPayloadHex, setConfPayloadHex] = useState("");
  const [confProofAccountsRaw, setConfProofAccountsRaw] = useState("");
  const [pendingApplied, setPendingApplied] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [claimedResult, setClaimedResult] = useState<{
    signature: string; recipient: string; instantSecret: string | null; asset: "SOL" | "USDC";
  } | null>(null);

  // Instant Wallet live balances & send-out state
  const [solLamports, setSolLamports] = useState<bigint>(BigInt(0));
  const [usdcRaw, setUsdcRaw] = useState<bigint>(BigInt(0));
  const [loadingBalances, setLoadingBalances] = useState(false);
  const [sendAsset, setSendAsset] = useState<"SOL" | "USDC">("SOL");
  const [sendTo, setSendTo] = useState("");
  const [sendAmount, setSendAmount] = useState("");
  const [sendingOut, setSendingOut] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendTxSig, setSendTxSig] = useState<string | null>(null);

  const connection = useMemo(() => new Connection(RPC_URL, "confirmed"), []);

  const refreshInstantBalances = useCallback(async (ownerBase58: string) => {
    setLoadingBalances(true);
    try {
      const owner = new PublicKey(ownerBase58);
      const lamports = await connection.getBalance(owner, "confirmed");
      setSolLamports(BigInt(lamports));

      const ata = getAssociatedTokenAddressSync(DEVNET_USDC_MINT, owner);
      const ataInfo = await connection.getAccountInfo(ata, "confirmed");
      if (ataInfo && ataInfo.data.length >= 72) {
        const view = new DataView(ataInfo.data.buffer, ataInfo.data.byteOffset, ataInfo.data.byteLength);
        setUsdcRaw(view.getBigUint64(64, true));
      } else {
        setUsdcRaw(BigInt(0));
      }
    } catch {
      // ignore transient RPC errors
    } finally {
      setLoadingBalances(false);
    }
  }, [connection]);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const parsed = parseTwoChannelFragment(window.location.hash);
      setIsTwoChannel(parsed.isTwoChannel);
      setSecretStr(parsed.secretA);
    }
    async function load() {
      try {
        const pda = new PublicKey(params.id);
        setLinkData(await fetchHushLink(connection, pda));
      } catch {
        setLinkData(null);
      } finally {
        setLoading(false);
      }
    }
    if (params?.id) load();
  }, [params?.id, connection]);

  useEffect(() => {
    if (claimedResult?.instantSecret) {
      setSendAsset(claimedResult.asset);
      refreshInstantBalances(claimedResult.recipient);
    }
  }, [claimedResult, refreshInstantBalances]);

  async function handleClaim(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!linkData || avenue === "fiat") return;

    let claimKp: Keypair | null = null;
    if (isTwoChannel) {
      if (!secretB.trim()) {
        return setError("Enter the second-channel unlock code to reconstruct the claim key.");
      }
      const derived = await deriveTwoChannelKeypair(secretStr, secretB);
      if (!derived || !derived.claimKeypair.publicKey.equals(linkData.claimPubkey)) {
        return setError("Invalid link fragment or second-channel unlock code.");
      }
      claimKp = derived.claimKeypair;
    } else {
      claimKp = keypairFromFragmentSecret(secretStr);
      if (!claimKp || !claimKp.publicKey.equals(linkData.claimPubkey)) {
        return setError("Invalid or missing secret key in URL #fragment.");
      }
    }

    let recipientPubkey: PublicKey;
    let instantSecret: string | null = null;

    if (avenue === "instant") {
      const wallet = getOrCreateInstantWallet();
      recipientPubkey = wallet.keypair.publicKey;
      instantSecret = wallet.secretKeyBase58;
    } else {
      if (!isValidSolanaAddress(customAddress)) return setError("Paste a valid Solana address.");
      recipientPubkey = new PublicKey(customAddress.trim());
    }

    setClaiming(true);
    try {
      if (linkData.isConfidential) {
        if (!linkData.mint) {
          throw new Error("Confidential link is missing token mint.");
        }
        const cleanHex = confPayloadHex.trim().replace(/^0x/i, "");
        if (!cleanHex || cleanHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleanHex)) {
          throw new Error("Provide a valid hex-encoded confidential transfer instruction payload.");
        }
        const instructionData = new Uint8Array(
          cleanHex.match(/.{1,2}/g)!.map((b) => parseInt(b, 16))
        );
        const addrs = confProofAccountsRaw
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (addrs.length !== 3) {
          throw new Error("Provide exactly 3 proof context public keys separated by commas or whitespace.");
        }
        const prepared: PreparedConfidentialPayload = {
          instructionData,
          proofContextAccounts: [
            new PublicKey(addrs[0]),
            new PublicKey(addrs[1]),
            new PublicKey(addrs[2]),
          ],
        };
        if (isTwoChannel) {
          setSecretB("");
        }

        const confRes = await runConfidentialClaimFlow({
          connection,
          claimKeypair: claimKp,
          maker: linkData.maker,
          recipient: recipientPubkey,
          mint: linkData.mint,
          prepared,
          onStageChange: (st) => setConfStage(st),
          buildApplyPendingBalanceIx: async () => {
            throw new Error(
              "Confidential claim settled; run Token-2022 applyPendingBalance in your confidential client helper to credit available balance."
            );
          },
          signApplyPendingTx: async (applyTx) => applyTx,
        }).catch((applyErr: unknown) => {
          const msg = applyErr instanceof Error ? applyErr.message : "";
          const sigMatch = msg.match(/[1-9A-HJ-NP-Za-km-z]{87,88}/);
          if (sigMatch) {
            setPendingApplied(false);
            return {
              claimSignature: sigMatch[0],
              applyPendingSignature: "",
              pendingBalanceApplied: false,
            };
          }
          throw applyErr;
        });

        setPendingApplied(confRes.pendingBalanceApplied);
        setClaimedResult({
          signature: confRes.claimSignature,
          recipient: recipientPubkey.toBase58(),
          instantSecret,
          asset: linkData.asset,
        });
        return;
      }

      const metaRes = await fetch("/api/claim");
      const meta = await metaRes.json();
      if (!meta.feePayer) throw new Error("Relayer offline");

      const feePayer = new PublicKey(meta.feePayer);
      const ix = linkData.asset === "SOL"
        ? buildClaimSolLinkIx({ feePayer, claimAuthority: claimKp.publicKey, maker: linkData.maker, recipient: recipientPubkey })
        : buildClaimSplLinkIx({ feePayer, claimAuthority: claimKp.publicKey, maker: linkData.maker, recipient: recipientPubkey, mint: linkData.mint! });

      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer, blockhash, lastValidBlockHeight }).add(ix);
      tx.partialSign(claimKp);
      if (isTwoChannel) {
        setSecretB("");
      }

      const serialized = tx.serialize({ requireAllSignatures: false }).toString("base64");
      const res = await fetch("/api/claim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transaction: serialized }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Claim failed");

      setClaimedResult({
        signature: json.signature,
        recipient: recipientPubkey.toBase58(),
        instantSecret,
        asset: linkData.asset,
      });
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to claim Hush Link.");
    } finally {
      setClaiming(false);
    }
  }

  function handleFillMax() {
    setSendError(null);
    if (sendAsset === "SOL") {
      const reserve = BigInt(5_000);
      const maxSol = solLamports > reserve ? solLamports - reserve : BigInt(0);
      setSendAmount(formatAssetAmount(maxSol, "SOL"));
    } else {
      setSendAmount(formatAssetAmount(usdcRaw, "USDC"));
    }
  }

  async function handleSendFromInstantWallet(e: React.FormEvent) {
    e.preventDefault();
    setSendError(null);
    setSendTxSig(null);
    if (!claimedResult?.instantSecret) return;

    if (!isValidSolanaAddress(sendTo)) {
      return setSendError("Enter a valid destination Solana address.");
    }
    const rawAmt = parseAssetAmount(sendAmount, sendAsset);
    if (rawAmt <= BigInt(0)) {
      return setSendError("Enter a valid amount greater than 0.");
    }

    const senderKp = Keypair.fromSecretKey(bs58.decode(claimedResult.instantSecret));
    const destPubkey = new PublicKey(sendTo.trim());

    if (sendAsset === "SOL") {
      if (solLamports < rawAmt + BigInt(5_000)) {
        return setSendError("Insufficient SOL balance (keep 0.000005 SOL for network fee).");
      }
    } else {
      if (usdcRaw < rawAmt) {
        return setSendError("Insufficient Devnet USDC balance.");
      }
      if (solLamports < BigInt(5_000)) {
        return setSendError("0 SOL for network fee. Export your private key below into Phantom/Solflare or fund ~0.003 SOL on Devnet.");
      }
    }

    setSendingOut(true);
    try {
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: senderKp.publicKey, blockhash, lastValidBlockHeight });

      if (sendAsset === "SOL") {
        tx.add(
          SystemProgram.transfer({
            fromPubkey: senderKp.publicKey,
            toPubkey: destPubkey,
            lamports: Number(rawAmt),
          })
        );
      } else {
        const sourceAta = getAssociatedTokenAddressSync(DEVNET_USDC_MINT, senderKp.publicKey);
        const destAta = getAssociatedTokenAddressSync(DEVNET_USDC_MINT, destPubkey, true);
        const destAtaInfo = await connection.getAccountInfo(destAta, "confirmed");
        if (!destAtaInfo) {
          if (solLamports < BigInt(2_100_000)) {
            setSendingOut(false);
            return setSendError("Destination needs a USDC token account (~0.0021 SOL rent). Export private key or send to a wallet with USDC initialized.");
          }
          tx.add(
            createAssociatedTokenAccountInstruction(
              senderKp.publicKey,
              destAta,
              destPubkey,
              DEVNET_USDC_MINT
            )
          );
        }
        tx.add(
          createTransferCheckedInstruction(
            sourceAta,
            DEVNET_USDC_MINT,
            destAta,
            senderKp.publicKey,
            rawAmt,
            6
          )
        );
      }

      tx.sign(senderKp);
      const sig = await connection.sendRawTransaction(tx.serialize(), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
      });
      await connection.confirmTransaction(sig, "confirmed");
      setSendTxSig(sig);
      setSendAmount("");
      await refreshInstantBalances(claimedResult.recipient);
    } catch (err: unknown) {
      setSendError(err instanceof Error ? err.message : "Outgoing transfer failed.");
    } finally {
      setSendingOut(false);
    }
  }

  if (loading) return <div className="max-w-lg mx-auto py-24 text-center text-[#5C6661] text-[15px]">Verifying on-chain escrow...</div>;

  if (!linkData && !claimedResult) {
    return (
      <div className="max-w-lg mx-auto px-5 py-20 text-center space-y-3">
        <h1 className="text-2xl font-extrabold text-[#17231C]">Link Already Claimed or Invalid</h1>
        <p className="text-[14px] text-[#5C6661]">This Hush Link escrow PDA no longer exists on {getClusterLabel()} (already claimed or recalled by the sender).</p>
      </div>
    );
  }

  const netDisplay = linkData
    ? `${formatAssetAmount(calculateProtocolFee(linkData.amount, linkData.asset).net, linkData.asset)} ${linkData.asset}`
    : "";

  return (
    <div className="max-w-xl w-full mx-auto px-5 py-12 flex flex-col gap-6">
      {!claimedResult && linkData ? (
        <form onSubmit={handleClaim} className="bg-[#FFFFFF] border border-[#E2EBE6] rounded-3xl p-6 sm:p-8 space-y-6 shadow-[0_20px_50px_-15px_rgba(23,35,28,0.08)]">
          <div className="text-center space-y-1.5 pb-5 border-b border-[#E2EBE6]">
            <span className="inline-flex px-3 py-1 rounded-full bg-[#E7F7F0] text-[#00C076] text-xs font-bold">
              {isTwoChannel ? "Two-Channel Protected Escrow" : "Gasless Hush Link Escrow"}
            </span>
            <h1 className="text-3xl sm:text-4xl font-extrabold tracking-[-0.03em] text-[#17231C]">{netDisplay}</h1>
            <p className="text-[13px] text-[#5C6661]">Zero wallet connection • Network gas sponsored by hushsend.</p>
          </div>

          {isTwoChannel && (
            <div className="space-y-1.5">
              <label className="text-[12px] font-bold text-[#17231C] flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-[#00C076]" /> Enter Second-Channel Unlock Code
              </label>
              <input
                type="text"
                autoComplete="off"
                value={secretB}
                onChange={(e) => setSecretB(e.target.value.trim())}
                placeholder="Paste 22-character unlock code sent separately"
                className="w-full bg-[#F4FAF6] border border-[#00C076] rounded-2xl px-4 py-2.5 font-mono-tabular text-[13px] text-[#17231C] outline-none"
              />
            </div>
          )}

          <div className="space-y-2.5">
            <label className="text-[13px] font-bold text-[#17231C]">Where do you want to receive your funds?</label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {[
                { id: "instant" as Avenue, title: "Instant Hush Wallet", sub: "No app or wallet needed", icon: Smartphone },
                { id: "wallet" as Avenue, title: "Solana Wallet", sub: "Phantom, Solflare, Ledger", icon: Wallet },
                { id: "exchange" as Avenue, title: "Crypto Exchange", sub: "Binance, Coinbase, Luno", icon: Building2 },
                { id: "fiat" as Avenue, title: "Off-Ramp Widget", sub: "Third-party cash-out (Roadmap)", icon: CreditCard },
              ].map((opt) => {
                const Icon = opt.icon;
                const active = avenue === opt.id;
                return (
                  <button key={opt.id} type="button" onClick={() => { setAvenue(opt.id); setError(null); }}
                    className={`p-3.5 rounded-2xl border text-left transition-all flex items-start gap-3 cursor-pointer ${
                      active ? "bg-[#E7F7F0]/70 border-[#00C076] shadow-xs" : "bg-[#F9FCFA] border-[#E2EBE6] hover:border-[#00C076]/50"
                    }`}>
                    <Icon className={`w-4 h-4 mt-0.5 shrink-0 ${active ? "text-[#00C076]" : "text-[#5C6661]"}`} />
                    <div>
                      <div className="text-[13px] font-bold text-[#17231C]">{opt.title}</div>
                      <div className="text-[11px] text-[#5C6661]">{opt.sub}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {avenue === "instant" && (
            <div className="p-4 rounded-2xl bg-[#F4FAF6] border border-[#E2EBE6] text-[13px] text-[#5C6661] space-y-1">
              <div className="text-[#17231C] font-bold flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-[#00C076]" /> Self-Custodial Browser Wallet
              </div>
              <p>Generates a local Ed25519 Solana wallet in your browser with 0 SOL needed. Send funds out or export your private key anytime.</p>
            </div>
          )}

          {(avenue === "wallet" || avenue === "exchange") && (
            <div className="space-y-2">
              {avenue === "exchange" && (
                <div className="flex items-center justify-between text-[13px] text-[#5C6661]">
                  <span className="font-medium">Select Exchange:</span>
                  <select value={exchangeName} onChange={(e) => setExchangeName(e.target.value)}
                    className="bg-[#F9FCFA] border border-[#E2EBE6] rounded-xl px-3 py-1.5 font-semibold text-[#17231C]">
                    {["Binance", "Coinbase", "Bybit", "Luno", "VALR", "Other"].map((ex) => <option key={ex}>{ex}</option>)}
                  </select>
                </div>
              )}
              <input type="text" value={customAddress} onChange={(e) => setCustomAddress(e.target.value)}
                placeholder={avenue === "exchange" ? `Paste ${exchangeName} Solana (${linkData.asset}) deposit address` : "Paste Solana wallet address"}
                className="w-full bg-[#F9FCFA] border border-[#E2EBE6] focus:border-[#00C076] rounded-2xl px-4 py-3 font-mono-tabular text-[12px] outline-none" />
              {avenue === "exchange" && (
                <p className="text-[12px] text-[#B45309] font-medium">Select the Solana network on {exchangeName} and verify no deposit memo is required before copying your address.</p>
              )}
            </div>
          )}

          {avenue === "fiat" && (
            <div className="p-4 rounded-2xl bg-[#F4FAF6] border border-[#E2EBE6] text-[13px] text-[#5C6661] space-y-2">
              <div className="font-bold text-[#17231C]">Modular Third-Party Off-Ramp Widget (Roadmap)</div>
              <p>In an upcoming release, HushSend will integrate modular third-party off-ramp widgets (subject to provider availability) so recipients can cash out claimed USDC directly. For immediate Devnet testing, select Instant Hush Wallet, Solana Wallet, or Crypto Exchange above.</p>
            </div>
          )}

          {linkData.isConfidential && (
            <div className="p-4 rounded-2xl bg-[#F4FAF6] border border-[#E2EBE6] space-y-2.5">
              <div className="text-[12px] font-bold text-[#17231C]">Confidential Claim Payload &amp; 3 Proof Context Accounts</div>
              <input
                type="text"
                value={confPayloadHex}
                onChange={(e) => setConfPayloadHex(e.target.value)}
                placeholder="Hex confidential transfer instruction bytes (0x...)"
                className="w-full bg-[#FFFFFF] border border-[#E2EBE6] focus:border-[#00C076] rounded-xl px-3.5 py-2.5 font-mono-tabular text-[12px] text-[#17231C] outline-none"
              />
              <input
                type="text"
                value={confProofAccountsRaw}
                onChange={(e) => setConfProofAccountsRaw(e.target.value)}
                placeholder="3 proof context pubkeys (comma or space separated)"
                className="w-full bg-[#FFFFFF] border border-[#E2EBE6] focus:border-[#00C076] rounded-xl px-3.5 py-2.5 font-mono-tabular text-[12px] text-[#17231C] outline-none"
              />
              {confStage !== "idle" && (
                <div className="text-[12px] font-medium text-[#00C076]">
                  Stage: {confStage === "claiming" ? "1/2 Claiming confidential transfer" : confStage === "applying_pending" ? "2/2 Applying pending balance" : "Completed"}
                </div>
              )}
            </div>
          )}

          {error && <div className="p-3 rounded-2xl bg-[#FEF2F2] border border-[#FECACA] text-[13px] font-medium text-[#DC2626]">{error}</div>}

          <button type="submit" disabled={claiming || avenue === "fiat"}
            className="w-full py-4 rounded-full bg-[#00C076] hover:bg-[#16C784] disabled:opacity-45 text-[#FFFFFF] font-bold text-[15px] shadow-[0_10px_24px_-6px_rgba(0,192,118,0.5)] cursor-pointer">
            {claiming ? "Sponsoring Gas & Settling..." : `Claim ${netDisplay} Now`}
          </button>
        </form>
      ) : claimedResult && (
        <div className="bg-[#FFFFFF] border border-[#E2EBE6] rounded-3xl p-6 sm:p-8 space-y-5 shadow-[0_20px_50px_-15px_rgba(23,35,28,0.08)]">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#E7F7F0] text-[#00C076] font-bold text-[13px]"><Check className="w-4 h-4" /> Claimed Successfully</span>
            <a href={getExplorerTxUrl(claimedResult.signature)} target="_blank" rel="noopener noreferrer"
              className="text-[13px] font-bold text-[#00C076] hover:underline flex items-center gap-1">Explorer <ExternalLink className="w-3.5 h-3.5" /></a>
          </div>

          <div className="bg-[#F9FCFA] border border-[#E2EBE6] rounded-2xl p-4 text-[12px] space-y-1">
            <div className="text-[#5C6661] font-medium">Destination Address</div>
            <div className="font-mono-tabular font-semibold break-all text-[#17231C]">{claimedResult.recipient}</div>
          </div>

          {pendingApplied !== null && (
            <div className={`p-3.5 rounded-2xl border text-[12px] font-medium ${
              pendingApplied
                ? "bg-[#E7F7F0] border-[#00C076]/30 text-[#17231C]"
                : "bg-[#FFFBEB] border-[#FDE68A] text-[#B45309]"
            }`}>
              {pendingApplied
                ? "Confidential pending balance applied to available balance."
                : "Claim settled on-chain with pendingBalanceApplied: false. Apply pending balance on the destination Token-2022 account to credit available balance."}
            </div>
          )}

          {claimedResult.instantSecret && (
            <>
              <div className="p-4 rounded-2xl bg-[#F4FAF6] border border-[#E2EBE6] space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-[12px] font-bold text-[#17231C]">Instant Wallet Balances (Devnet)</span>
                  <button
                    type="button"
                    onClick={() => refreshInstantBalances(claimedResult.recipient)}
                    className="text-[12px] font-semibold text-[#00C076] flex items-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingBalances ? "animate-spin" : ""}`} /> Refresh
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <div className="bg-[#FFFFFF] border border-[#E2EBE6] rounded-xl p-3">
                    <div className="text-[11px] text-[#5C6661]">SOL</div>
                    <div className="font-mono-tabular font-bold text-[15px] text-[#17231C]">
                      {formatAssetAmount(solLamports, "SOL")}
                    </div>
                  </div>
                  <div className="bg-[#FFFFFF] border border-[#E2EBE6] rounded-xl p-3">
                    <div className="text-[11px] text-[#5C6661]">USDC</div>
                    <div className="font-mono-tabular font-bold text-[15px] text-[#17231C]">
                      {formatAssetAmount(usdcRaw, "USDC")}
                    </div>
                  </div>
                </div>

                <form onSubmit={handleSendFromInstantWallet} className="pt-2 border-t border-[#E2EBE6] space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] font-bold text-[#17231C] flex items-center gap-1">
                      <ArrowUpRight className="w-3.5 h-3.5 text-[#00C076]" /> Send to Another Address
                    </span>
                    <div className="flex gap-1 bg-[#FFFFFF] border border-[#E2EBE6] rounded-lg p-0.5 text-[11px] font-bold">
                      {(["SOL", "USDC"] as const).map((sym) => (
                        <button
                          key={sym}
                          type="button"
                          onClick={() => { setSendAsset(sym); setSendAmount(""); setSendError(null); }}
                          className={`px-2.5 py-1 rounded-md cursor-pointer ${sendAsset === sym ? "bg-[#00C076] text-[#FFFFFF]" : "text-[#5C6661]"}`}
                        >
                          {sym}
                        </button>
                      ))}
                    </div>
                  </div>

                  <input
                    type="text"
                    value={sendTo}
                    onChange={(e) => setSendTo(e.target.value)}
                    placeholder="Recipient Solana wallet or exchange deposit address"
                    className="w-full bg-[#FFFFFF] border border-[#E2EBE6] focus:border-[#00C076] rounded-xl px-3.5 py-2.5 font-mono-tabular text-[12px] outline-none"
                  />

                  <div className="flex gap-2">
                    <input
                      type="text"
                      inputMode="decimal"
                      value={sendAmount}
                      onChange={(e) => setSendAmount(e.target.value)}
                      placeholder={`Amount (${sendAsset})`}
                      className="flex-1 bg-[#FFFFFF] border border-[#E2EBE6] focus:border-[#00C076] rounded-xl px-3.5 py-2.5 font-mono-tabular text-[13px] outline-none"
                    />
                    <button
                      type="button"
                      onClick={handleFillMax}
                      className="px-3 rounded-xl bg-[#FFFFFF] border border-[#E2EBE6] text-[12px] font-bold text-[#17231C] hover:border-[#00C076] cursor-pointer"
                    >
                      Max
                    </button>
                    <button
                      type="submit"
                      disabled={sendingOut}
                      className="px-4 rounded-xl bg-[#17231C] hover:bg-[#2A3A31] disabled:opacity-45 text-[#FFFFFF] text-[12px] font-bold cursor-pointer"
                    >
                      {sendingOut ? "Sending..." : "Send"}
                    </button>
                  </div>

                  {sendError && (
                    <div className="p-2.5 rounded-xl bg-[#FEF2F2] border border-[#FECACA] text-[12px] text-[#DC2626]">
                      {sendError}
                    </div>
                  )}
                  {sendTxSig && (
                    <div className="p-2.5 rounded-xl bg-[#E7F7F0] text-[12px] text-[#17231C] flex items-center justify-between">
                      <span className="font-semibold text-[#00C076]">Sent successfully</span>
                      <a
                        href={getExplorerTxUrl(sendTxSig)}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-bold text-[#00C076] underline flex items-center gap-1"
                      >
                        Explorer <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                  )}
                </form>
              </div>

              <div className="p-4 rounded-2xl bg-[#FFFBEB] border border-[#FDE68A] space-y-2.5 text-[13px]">
                <div className="text-[#B45309] font-bold flex items-center gap-1.5">
                  <KeyRound className="w-4 h-4" /> Back Up Your Instant Wallet Key
                </div>
                <p className="text-[#5C6661]">This wallet lives in your browser storage. Copy your Base58 secret key to import into Phantom or Solflare anytime.</p>
                <button type="button" onClick={() => { navigator.clipboard.writeText(claimedResult.instantSecret!); setCopiedKey(true); setTimeout(() => setCopiedKey(false), 2000); }}
                  className="px-4 py-2 rounded-full bg-[#17231C] text-[#FFFFFF] text-[12px] font-bold flex items-center gap-1.5 cursor-pointer">
                  {copiedKey ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                  {copiedKey ? "Private Key Copied" : "Copy Private Key"}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
