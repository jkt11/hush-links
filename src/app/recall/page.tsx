"use client";

import React, { useState } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { PublicKey, Transaction } from "@solana/web3.js";
import { RotateCcw, Search, ShieldCheck } from "lucide-react";
import {
  DecodedHushLink, buildCancelSolLinkIx, buildCancelSplLinkIx,
  fetchHushLink, formatAssetAmount,
} from "@/lib/hush-links";
import {
  PreparedConfidentialPayload, runConfidentialRecallFlow,
} from "@/lib/confidential-client";

export default function RecallPage() {
  const { connection } = useConnection();
  const { publicKey, sendTransaction, signTransaction, connected } = useWallet();
  const [input, setInput] = useState("");
  const [linkData, setLinkData] = useState<DecodedHushLink | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confPayloadRaw, setConfPayloadRaw] = useState("");
  const [proofContextRaw, setProofContextRaw] = useState("");

  async function handleLookup(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setStatus(null);
    setLinkData(null);
    const raw = input.trim();
    if (!raw) {
      setError("Paste a valid Hush Link URL or Escrow ID.");
      return;
    }
    const match = raw.match(/\/c\/([1-9A-HJ-NP-Za-km-z]{32,44})/);
    const candidate = match
      ? match[1]
      : raw.split("#")[0].split("?")[0].split("/").filter(Boolean).pop() || "";
    let pda: PublicKey;
    try {
      pda = new PublicKey(candidate);
    } catch {
      setError("Paste a valid Hush Link URL or Escrow ID.");
      return;
    }
    try {
      const decoded = await fetchHushLink(connection, pda);
      if (!decoded) {
        setError("No active escrow found—this link may have already been claimed or refunded.");
        return;
      }
      setLinkData(decoded);
    } catch {
      setError("Unable to reach RPC to inspect this escrow. Retry in a moment.");
    }
  }

  function parseConfidentialInputs(): PreparedConfidentialPayload {
    const cleanHex = confPayloadRaw.trim().replace(/^0x/i, "");
    if (!cleanHex || cleanHex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(cleanHex)) {
      throw new Error("Provide a valid hex-encoded confidential recall instruction payload.");
    }
    const instructionData = new Uint8Array(
      cleanHex.match(/.{1,2}/g)!.map((byte) => parseInt(byte, 16))
    );
    const addrs = proofContextRaw
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (addrs.length !== 3) {
      throw new Error("Provide exactly 3 proof context public keys separated by commas or whitespace.");
    }
    const proofContextAccounts: [PublicKey, PublicKey, PublicKey] = [
      new PublicKey(addrs[0]),
      new PublicKey(addrs[1]),
      new PublicKey(addrs[2]),
    ];
    return { instructionData, proofContextAccounts };
  }

  async function handleCancel() {
    if (!linkData || !connected || !publicKey) return;
    setBusy(true);
    setError(null);
    try {
      if (linkData.isConfidential) {
        if (!linkData.mint) {
          throw new Error("Confidential link is missing mint address.");
        }
        const prepared = parseConfidentialInputs();
        const res = await runConfidentialRecallFlow({
          connection,
          caller: publicKey,
          maker: linkData.maker,
          mint: linkData.mint,
          claimPubkey: linkData.claimPubkey,
          prepared,
          signAndSendRecallTx: async (tx) => sendTransaction(tx, connection),
        });
        setStatus(
          `Confidential link recalled. Tx: ${res.recallSignature}. Apply pending balance in your Token-2022 account to move funds from pending to available.`
        );
        setLinkData(null);
        return;
      }

      const ix = linkData.asset === "SOL"
        ? buildCancelSolLinkIx({ caller: publicKey, maker: linkData.maker, claimPubkey: linkData.claimPubkey })
        : buildCancelSplLinkIx({ caller: publicKey, maker: linkData.maker, claimPubkey: linkData.claimPubkey, mint: linkData.mint! });

      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: publicKey, blockhash, lastValidBlockHeight }).add(ix);
      const expectedMsgBytes = tx.compileMessage().serialize();
      let sig: string;
      if (signTransaction) {
        const signed = await signTransaction(tx);
        const signedMsgBytes = signed.compileMessage().serialize();
        if (
          signedMsgBytes.length !== expectedMsgBytes.length ||
          signedMsgBytes.some((byte, idx) => byte !== expectedMsgBytes[idx])
        ) {
          throw new Error("Wallet modified recall transaction instructions before signing. Broadcast aborted.");
        }
        sig = await connection.sendRawTransaction(signed.serialize(), {
          skipPreflight: false,
          preflightCommitment: "confirmed",
        });
      } else {
        sig = await sendTransaction(tx, connection);
      }
      await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
      setStatus(`Link cancelled and 100% of funds returned to your wallet. Tx: ${sig}`);
      setLinkData(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Could not cancel link.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-xl w-full mx-auto px-4 sm:px-6 py-12 space-y-6">
      <div className="text-center space-y-2">
        <span className="inline-flex px-3 py-1 rounded-full bg-[#E7F7F0] text-[#00C076] text-xs font-bold">Sender Protection</span>
        <h1 className="text-3xl sm:text-4xl font-extrabold tracking-[-0.03em] text-[#17231C]">Recall Unclaimed Link</h1>
        <p className="text-[14px] text-[#5C6661]">Sent a link to the wrong chat or changed your mind? Reclaim your funds anytime before they are claimed.</p>
      </div>

      <div className="bg-[#FFFFFF] border border-[#E2EBE6] rounded-3xl p-5 sm:p-7 space-y-5 shadow-[0_20px_50px_-15px_rgba(23,35,28,0.08)]">
        <div className="flex flex-wrap justify-between items-center gap-2 pb-4 border-b border-[#E2EBE6]">
          <span className="flex items-center gap-2 text-[13px] font-semibold text-[#17231C]">
            <ShieldCheck className="w-4 h-4 text-[#00C076]" /> Sender Wallet
          </span>
          <WalletMultiButton />
        </div>

        <form onSubmit={handleLookup} className="flex gap-2 min-w-0">
          <input type="text" value={input} onChange={(e) => setInput(e.target.value)}
            placeholder="Paste https://hushsend.site/c/..."
            className="min-w-0 flex-1 bg-[#F9FCFA] border border-[#E2EBE6] focus:border-[#00C076] rounded-2xl px-3.5 py-2.5 font-mono-tabular text-[12px] text-[#17231C] outline-none" />
          <button type="submit" className="px-4 py-2.5 rounded-2xl bg-[#00C076] hover:bg-[#16C784] text-[#FFFFFF] text-[13px] font-bold flex items-center gap-1.5 shrink-0 cursor-pointer">
            <Search className="w-4 h-4" /> Check
          </button>
        </form>

        {linkData && (
          <div className="p-4 rounded-2xl bg-[#F4FAF6] border border-[#E2EBE6] space-y-3 text-[13px]">
            <div className="flex justify-between">
              <span className="text-[#5C6661]">Available to Reclaim</span>
              <span className="font-mono-tabular font-bold text-[#00C076]">{formatAssetAmount(linkData.amount, linkData.asset)} {linkData.asset}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#5C6661]">Sender</span>
              <span className="font-mono-tabular text-[#17231C]">{linkData.maker.toBase58().slice(0, 6)}...{linkData.maker.toBase58().slice(-6)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-[#5C6661]">Auto-Expiry</span>
              <span className="font-mono-tabular text-[#17231C]">{new Date(linkData.expiresAt * 1000).toLocaleDateString()}</span>
            </div>
            {linkData.isConfidential && (
              <div className="space-y-2.5 pt-2 border-t border-[#E2EBE6]">
                <div className="text-[12px] font-semibold text-[#17231C]">Confidential Recall Payload &amp; 3 Proof Context Accounts</div>
                <input
                  type="text"
                  value={confPayloadRaw}
                  onChange={(e) => setConfPayloadRaw(e.target.value)}
                  placeholder="Hex confidential recall instruction bytes (0x...)"
                  className="w-full bg-[#FFFFFF] border border-[#E2EBE6] focus:border-[#00C076] rounded-xl px-3 py-2 font-mono-tabular text-[12px] text-[#17231C] outline-none"
                />
                <input
                  type="text"
                  value={proofContextRaw}
                  onChange={(e) => setProofContextRaw(e.target.value)}
                  placeholder="3 proof context pubkeys (comma or space separated)"
                  className="w-full bg-[#FFFFFF] border border-[#E2EBE6] focus:border-[#00C076] rounded-xl px-3 py-2 font-mono-tabular text-[12px] text-[#17231C] outline-none"
                />
              </div>
            )}
            <button type="button" onClick={handleCancel} disabled={!connected || busy}
              className="w-full py-3 rounded-full bg-[#17231C] hover:bg-[#00C076] text-[#FFFFFF] font-bold text-[14px] flex items-center justify-center gap-2 disabled:opacity-45 transition-colors cursor-pointer">
              <RotateCcw className="w-4 h-4" /> {busy ? "Refunding..." : connected ? "Recall & Refund Full Amount" : "Connect Sender Wallet to Recall"}
            </button>
          </div>
        )}

        {status && <div className="p-3.5 rounded-2xl bg-[#E7F7F0] border border-[#00C076]/30 text-[13px] font-medium text-[#17231C] break-all">{status}</div>}
        {error && <div className="p-3.5 rounded-2xl bg-[#FEF2F2] border border-[#FECACA] text-[13px] font-medium text-[#DC2626]">{error}</div>}
      </div>
    </div>
  );
}
