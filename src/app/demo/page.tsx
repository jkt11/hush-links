"use client";

import React, { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { Transaction } from "@solana/web3.js";
import QRCode from "react-qr-code";
import {
  ArrowRight, Building2, Check, Copy, ExternalLink,
  KeyRound, Link2, ShieldCheck, Smartphone, Sparkles, Wallet, XCircle,
} from "lucide-react";
import {
  AssetKind, LinkSecurityMode, buildCreateSolLinkIx, buildCreateSplLinkIx,
  calculateProtocolFee, deriveHushLinkPda, deriveTwoChannelKeypair,
  encodeTwoChannelFragment, formatAssetAmount, generateLinkSecret,
  generateTwoChannelSecrets, keypairFromFragmentSecret, parseAssetAmount,
  parseTwoChannelFragment,
} from "@/lib/hush-links";
import { getClusterLabel, getExplorerTxUrl } from "@/lib/hush-links";

const RECEIVER_CHANNELS = [
  { icon: Smartphone, label: "Instant Browser Wallet", tag: "0 SOL" },
  { icon: Wallet, label: "Solana Wallet", tag: "0 SOL" },
  { icon: Building2, label: "Exchange Deposit", tag: "0 SOL" },
  { icon: KeyRound, label: "Claim Codes", tag: "No Link" },
];

const EXPIRY_OPTIONS = [
  { label: "24h", seconds: 86400 },
  { label: "7d", seconds: 604800 },
  { label: "30d", seconds: 2592000 },
];

export default function HomePage() {
  const router = useRouter();
  const { connection } = useConnection();
  const { publicKey, sendTransaction, signTransaction, connected } = useWallet();
  const [asset, setAsset] = useState<AssetKind>("SOL");
  const [amountInput, setAmountInput] = useState("0.1");
  const [expirySeconds, setExpirySeconds] = useState(604800);
  const [securityMode, setSecurityMode] = useState<LinkSecurityMode>("standard");
  const [submitting, setSubmitting] = useState(false);
  const [submitStage, setSubmitStage] = useState("Locking Escrow...");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"url" | "code" | null>(null);
  const [redeemInput, setRedeemInput] = useState("");
  const [redeemError, setRedeemError] = useState<string | null>(null);
  const [createdLink, setCreatedLink] = useState<{
    url: string;
    code: string;
    unlockCode: string | null;
    pda: string;
    signature: string;
    amountDisplay: string;
    mode: LinkSecurityMode;
  } | null>(null);

  const parsedAmount = useMemo(() => {
    try {
      return parseAssetAmount(amountInput, asset);
    } catch {
      return BigInt(0);
    }
  }, [amountInput, asset]);
  const { fee, net } = useMemo(() => calculateProtocolFee(parsedAmount, asset), [parsedAmount, asset]);
  const minAmount = asset === "SOL" ? BigInt(10_000_000) : BigInt(1_000_000);

  async function handleCreateLink(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!connected || !publicKey) return setError(`Connect a ${getClusterLabel()} wallet in the card first.`);
    if (parsedAmount < minAmount) return setError(asset === "SOL" ? "Minimum 0.01 SOL" : "Minimum 1.00 USDC");

    setSubmitting(true);
    setSubmitStage("Preparing Escrow...");
    try {
      let fragment = "";
      let shareCode = "";
      let unlockCode: string | null = null;
      let claimPubkey;
      let linkPda;

      if (securityMode === "two_channel") {
        const secrets = generateTwoChannelSecrets();
        const derived = await deriveTwoChannelKeypair(secrets.secretA, secrets.secretB);
        if (!derived) {
          throw new Error("Failed to derive two-channel claim keypair.");
        }
        claimPubkey = derived.claimKeypair.publicKey;
        linkPda = derived.linkPda;
        fragment = encodeTwoChannelFragment(secrets.secretA);
        shareCode = fragment;
        unlockCode = secrets.secretB;
      } else {
        const generated = generateLinkSecret();
        claimPubkey = generated.claimKeypair.publicKey;
        linkPda = generated.linkPda;
        fragment = generated.secretBase58;
        shareCode = generated.secretBase58;
      }

      const expiresAt = Math.floor(Date.now() / 1000) + expirySeconds;
      const ix = asset === "SOL"
        ? buildCreateSolLinkIx({
            maker: publicKey,
            claimPubkey,
            amount: parsedAmount,
            expiresAt,
          })
        : buildCreateSplLinkIx({
            maker: publicKey,
            claimPubkey,
            amount: parsedAmount,
            expiresAt,
          });

      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: publicKey, blockhash, lastValidBlockHeight }).add(ix);
      setSubmitStage("Simulating Escrow...");
      const sim = await connection.simulateTransaction(tx);
      if (sim.value.err) {
        const logTail = (sim.value.logs || []).slice(-3).join(" | ");
        throw new Error(
          "Escrow simulation failed (" +
            JSON.stringify(sim.value.err) +
            ")" +
            (logTail ? ": " + logTail : "")
        );
      }

      const hostLabel = typeof window !== "undefined" ? window.location.host : "this app";
      let signature: string;
      if (signTransaction) {
        const expectedMsgBytes = tx.compileMessage().serialize();
        setSubmitStage("Sign in Wallet...");
        const signed = await Promise.race([
          signTransaction(tx),
          new Promise<never>((_, reject) =>
            setTimeout(
              () =>
                reject(
                  new Error(
                    `Mobile browser wallet bridge timed out. Open ${hostLabel} inside Phantom or Solflare's built-in browser to sign directly.`
                  )
                ),
              30_000
            )
          ),
        ]);
        const signedMsgBytes = signed.compileMessage().serialize();
        if (
          signedMsgBytes.length !== expectedMsgBytes.length ||
          signedMsgBytes.some((byte, idx) => byte !== expectedMsgBytes[idx])
        ) {
          throw new Error("Wallet modified transaction instructions before signing. Broadcast aborted.");
        }
        setSubmitStage(`Broadcasting to ${getClusterLabel()}...`);
        signature = await connection.sendRawTransaction(signed.serialize(), {
          skipPreflight: false,
          preflightCommitment: "confirmed",
        });
      } else {
        setSubmitStage("Approve in Wallet...");
        signature = await sendTransaction(tx, connection, { skipPreflight: false });
      }

      setSubmitStage("Confirming on Solana...");
      const deadline = Date.now() + 18_000;
      while (Date.now() < deadline) {
        try {
          const { value } = await Promise.race([
            connection.getSignatureStatuses([signature]),
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error("rpc-timeout")), 4000)),
          ]);
          const status = value[0];
          if (status?.err) {
            throw new Error("Transaction failed on-chain: " + JSON.stringify(status.err));
          }
          if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
            break;
          }
        } catch (pollErr: unknown) {
          if (pollErr instanceof Error && pollErr.message.startsWith("Transaction failed")) {
            throw pollErr;
          }
        }
        await new Promise((r) => setTimeout(r, 1500));
      }

      const origin = typeof window !== "undefined" ? window.location.origin : "https://hushsend.site";
      setCreatedLink({
        url: `${origin}/c/${linkPda.toBase58()}#${fragment}`,
        code: shareCode,
        unlockCode,
        pda: linkPda.toBase58(),
        signature,
        amountDisplay: `${formatAssetAmount(parsedAmount, asset)} ${asset}`,
        mode: securityMode,
      });
    } catch (err: unknown) {
      const anyErr = err as { name?: string; message?: string; error?: { message?: string } };
      const rawMsg = anyErr?.error?.message || anyErr?.message || String(err);
      const lower = rawMsg.toLowerCase();
      if (lower.includes("invalidaccountforfee") || lower.includes("insufficient lamports")) {
        setError(`Wallet has 0 ${getClusterLabel()} SOL to pay transaction and escrow rent fees.`);
      } else if (lower.includes("user rejected") || lower.includes("rejected the request") || lower.includes("4001")) {
        setError("Wallet approval was cancelled before signing.");
      } else if (lower.includes("timed out")) {
        setError(rawMsg);
      } else {
        const label = anyErr?.name && anyErr.name !== "Error" ? `[${anyErr.name}] ` : "";
        setError(label + (rawMsg || "Failed to create Hush Link."));
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRedeemCode(e: React.FormEvent) {
    e.preventDefault();
    setRedeemError(null);
    const trimmed = redeemInput.trim();
    if (!trimmed) return;

    if (trimmed.includes("#")) {
      const [beforeHash, rawHash] = trimmed.split("#");
      const parsed = parseTwoChannelFragment(rawHash || "");
      const match = beforeHash.match(/\/c\/([1-9A-HJ-NP-Za-km-z]{32,44})/);
      if (match && match[1]) {
        router.push(`/c/${match[1]}#${rawHash}`);
        return;
      }
      if (parsed.isTwoChannel) {
        setRedeemError("Open the full Two-Channel link URL so the escrow address is included.");
        return;
      }
      const kp = keypairFromFragmentSecret(rawHash || "");
      if (!kp) {
        setRedeemError("Enter a valid Claim Code or Hush Link.");
        return;
      }
      const [pda] = deriveHushLinkPda(kp.publicKey);
      router.push(`/c/${pda.toBase58()}#${rawHash}`);
      return;
    }

    const parsed = parseTwoChannelFragment(trimmed);
    if (parsed.isTwoChannel) {
      setRedeemError("Open the full Two-Channel link URL (contains #2c....) rather than pasting only the prefix.");
      return;
    }

    const kp = keypairFromFragmentSecret(trimmed);
    if (!kp) {
      setRedeemError("Enter a valid Claim Code or Hush Link.");
      return;
    }
    const [pda] = deriveHushLinkPda(kp.publicKey);
    router.push(`/c/${pda.toBase58()}#${trimmed}`);
  }

  return (
    <div className="w-full flex flex-col">
      <section className="w-full max-w-[1160px] mx-auto px-4 sm:px-8 pt-10 sm:pt-16 pb-14 sm:pb-24">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-start">
          <div className="lg:col-span-7 space-y-6">
            <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#E7F7F0] text-[#00C076] text-xs font-bold tracking-wide">
              <ShieldCheck className="w-3.5 h-3.5" /> Open-Source (MIT) • Solana Devnet • Non-Custodial Escrow
            </div>

            <h1 className="text-4xl sm:text-6xl font-extrabold tracking-[-0.04em] leading-[1.04] text-[#17231C]">
              Escrow payouts via <span className="text-[#00C076]">links &amp; Claim Codes.</span>
            </h1>

            <p className="text-[16px] sm:text-[18px] text-[#5C6661] leading-relaxed max-w-xl">
              Send SOL or USDC without knowing the recipient wallet address upfront. Recipients settle gaslessly with 0 SOL via /api/claim, and senders can recall unclaimed funds anytime.
            </p>

            <div className="space-y-2.5 pt-1">
              <div className="text-xs font-bold uppercase tracking-wider text-[#788078]">Supported settlement targets</div>
              <div className="flex flex-wrap gap-2">
                {RECEIVER_CHANNELS.map((ch) => {
                  const Icon = ch.icon;
                  return (
                    <div
                      key={ch.label}
                      className="inline-flex items-center gap-2 px-3.5 py-2 rounded-2xl bg-[#F9FCFA] border border-[#E2EBE6] text-[12px] font-semibold text-[#17231C]"
                    >
                      <Icon className="w-3.5 h-3.5 text-[#00C076]" />
                      <span>{ch.label}</span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[#E7F7F0] text-[#00C076] font-bold">
                        {ch.tag}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="lg:col-span-5 w-full min-w-0">
            <div className="flex items-center justify-between gap-2 mb-3">
              <span className="text-xs font-bold uppercase tracking-wider text-[#5C6661]">Create Link (Devnet)</span>
              <WalletMultiButton />
            </div>

            {!createdLink ? (
              <form
                onSubmit={handleCreateLink}
                className="w-full bg-[#FFFFFF] border border-[#E2EBE6] rounded-3xl p-4 sm:p-7 space-y-5 shadow-[0_20px_50px_-15px_rgba(23,35,28,0.10)]"
              >
                <div className="space-y-1.5">
                  <label className="text-[12px] font-semibold text-[#5C6661]">Amount &amp; Asset</label>
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="flex bg-[#F4FAF6] border border-[#E2EBE6] rounded-2xl p-1 shrink-0">
                      {(["SOL", "USDC"] as const).map((item) => (
                        <button
                          key={item}
                          type="button"
                          onClick={() => {
                            setAsset(item);
                            setAmountInput(item === "SOL" ? "0.1" : "5");
                          }}
                          className={`px-3.5 py-1.5 rounded-xl text-[13px] font-bold transition-colors cursor-pointer ${
                            asset === item ? "bg-[#00C076] text-[#FFFFFF] shadow-xs" : "text-[#5C6661] hover:text-[#17231C]"
                          }`}
                        >
                          {item}
                        </button>
                      ))}
                    </div>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={amountInput}
                      onChange={(e) => setAmountInput(e.target.value)}
                      className="min-w-0 flex-1 bg-[#F9FCFA] border border-[#E2EBE6] focus:border-[#00C076] rounded-2xl px-3.5 py-2 text-right font-mono-tabular text-lg sm:text-xl font-bold text-[#17231C] outline-none"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <label className="text-[12px] font-semibold text-[#5C6661]">Auto-Expiry</label>
                    <div className="grid grid-cols-3 gap-1 bg-[#F4FAF6] border border-[#E2EBE6] rounded-2xl p-1">
                      {EXPIRY_OPTIONS.map((o) => (
                        <button
                          key={o.seconds}
                          type="button"
                          onClick={() => setExpirySeconds(o.seconds)}
                          className={`py-1.5 rounded-xl text-[12px] font-semibold cursor-pointer ${
                            expirySeconds === o.seconds ? "bg-[#FFFFFF] text-[#00C076] shadow-xs" : "text-[#5C6661]"
                          }`}
                        >
                          {o.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-[12px] font-semibold text-[#5C6661]">Key Protection</label>
                    <div className="grid grid-cols-2 gap-1 bg-[#F4FAF6] border border-[#E2EBE6] rounded-2xl p-1">
                      <button
                        type="button"
                        onClick={() => setSecurityMode("standard")}
                        className={`py-1.5 rounded-xl text-[12px] font-semibold cursor-pointer ${
                          securityMode === "standard" ? "bg-[#FFFFFF] text-[#00C076] shadow-xs" : "text-[#5C6661]"
                        }`}
                      >
                        Standard
                      </button>
                      <button
                        type="button"
                        onClick={() => setSecurityMode("two_channel")}
                        className={`py-1.5 rounded-xl text-[12px] font-semibold cursor-pointer ${
                          securityMode === "two_channel" ? "bg-[#FFFFFF] text-[#00C076] shadow-xs" : "text-[#5C6661]"
                        }`}
                      >
                        2-Channel
                      </button>
                    </div>
                  </div>
                </div>

                {securityMode === "two_channel" && (
                  <div className="p-3 rounded-2xl bg-[#F4FAF6] border border-[#E2EBE6] text-[12px] text-[#5C6661]">
                    Generates two independent 128-bit secrets combined client-side via <strong className="text-[#17231C]">HKDF-SHA256</strong>: Secret A stays in the URL fragment and Secret B is sent separately.
                  </div>
                )}

                <div className="bg-[#F4FAF6] border border-[#E2EBE6] rounded-2xl p-3.5 sm:p-4 space-y-1.5 text-[12px] sm:text-[13px]">
                  <div className="flex justify-between gap-2 text-[#5C6661]">
                    <span>Gasless Relayer Fee (0%)</span>
                    <span className="font-mono-tabular font-medium shrink-0">{formatAssetAmount(fee, asset)} {asset}</span>
                  </div>
                  <div className="flex justify-between gap-2 font-bold text-[#17231C]">
                    <span>Recipient Receives (0 SOL Gas)</span>
                    <span className="font-mono-tabular text-[#00C076] shrink-0">{formatAssetAmount(net, asset)} {asset}</span>
                  </div>
                </div>

                {error && <div className="p-3 rounded-2xl bg-[#FEF2F2] border border-[#FECACA] text-[13px] font-medium text-[#DC2626]">{error}</div>}

                <button
                  type="submit"
                  disabled={submitting || !connected}
                  className="w-full py-3.5 sm:py-4 rounded-full bg-[#00C076] hover:bg-[#16C784] disabled:opacity-45 text-[#FFFFFF] font-bold text-[14px] sm:text-[15px] flex items-center justify-center gap-2 shadow-[0_10px_24px_-6px_rgba(0,192,118,0.5)] transition-all cursor-pointer"
                >
                  <Link2 className="w-4 h-4 shrink-0" />
                  <span>{submitting ? submitStage : connected ? `Create ${asset} Hush Link` : "Connect Wallet Above"}</span>
                  {!submitting && connected && <ArrowRight className="w-4 h-4 shrink-0" />}
                </button>
              </form>
            ) : (
              <div className="w-full bg-[#FFFFFF] border border-[#E2EBE6] rounded-3xl p-4 sm:p-7 space-y-5 shadow-[0_20px_50px_-15px_rgba(23,35,28,0.10)]">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                  <span className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#E7F7F0] text-[#00C076] font-bold">
                    <Sparkles className="w-4 h-4" /> Funded • {createdLink.amountDisplay}
                  </span>
                  <a
                    href={getExplorerTxUrl(createdLink.signature)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[#5C6661] hover:text-[#00C076] font-semibold flex items-center gap-1"
                  >
                    Explorer <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                </div>
                <div className="bg-[#F9FCFA] border border-[#E2EBE6] p-4 rounded-2xl w-fit mx-auto">
                  <QRCode value={createdLink.url} size={140} />
                </div>
                <div className="space-y-2">
                  <div className="flex gap-2 min-w-0">
                    <input
                      type="text"
                      readOnly
                      value={createdLink.url}
                      className="min-w-0 flex-1 bg-[#F9FCFA] border border-[#E2EBE6] rounded-2xl px-3 py-2.5 font-mono-tabular text-[12px] text-[#17231C] outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard.writeText(createdLink.url);
                        setCopied("url");
                        setTimeout(() => setCopied(null), 2000);
                      }}
                      className="px-4 py-2.5 rounded-2xl bg-[#00C076] text-[#FFFFFF] text-[13px] font-bold flex items-center gap-1.5 shrink-0 cursor-pointer"
                    >
                      {copied === "url" ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                      {copied === "url" ? "Copied Link" : "Copy Link"}
                    </button>
                  </div>

                  {createdLink.mode === "standard" && (
                    <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-[#F4FAF6] border border-[#E2EBE6] text-[12px]">
                      <span className="text-[#5C6661] truncate">
                        No-link mode: <strong className="font-mono-tabular text-[#17231C]">{createdLink.code.slice(0, 10)}...</strong>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(createdLink.code);
                          setCopied("code");
                          setTimeout(() => setCopied(null), 2000);
                        }}
                        className="font-bold text-[#00C076] hover:underline flex items-center gap-1 shrink-0 cursor-pointer"
                      >
                        {copied === "code" ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                        {copied === "code" ? "Copied Code" : "Copy Claim Code"}
                      </button>
                    </div>
                  )}
                </div>

                {createdLink.mode === "two_channel" && createdLink.unlockCode && (
                  <div className="p-3.5 rounded-2xl bg-[#FFFBEB] border border-[#FDE68A] space-y-2 text-[12px]">
                    <div className="font-bold text-[#B45309] flex items-center gap-1.5">
                      <KeyRound className="w-4 h-4 shrink-0" /> Send Unlock Code Over a Separate Channel
                    </div>
                    <div className="flex items-center justify-between gap-2 bg-[#FFFFFF] border border-[#FDE68A] rounded-xl px-3 py-2">
                      <span className="font-mono-tabular font-bold text-[#17231C] break-all">{createdLink.unlockCode}</span>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(createdLink.unlockCode!);
                          setCopied("code");
                          setTimeout(() => setCopied(null), 2000);
                        }}
                        className="font-bold text-[#B45309] hover:underline flex items-center gap-1 shrink-0 cursor-pointer"
                      >
                        {copied === "code" ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                        {copied === "code" ? "Copied" : "Copy"}
                      </button>
                    </div>
                  </div>
                )}

                <div className="flex justify-between pt-3 border-t border-[#E2EBE6] text-[12px] text-[#5C6661]">
                  <span className="font-mono-tabular">PDA: {createdLink.pda.slice(0, 6)}...{createdLink.pda.slice(-6)}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setCreatedLink(null);
                      setCopied(null);
                    }}
                    className="font-bold text-[#00C076] hover:underline cursor-pointer"
                  >
                    Create another →
                  </button>
                </div>
              </div>
            )}

            <form onSubmit={handleRedeemCode} className="mt-4 bg-[#F9FCFA] border border-[#E2EBE6] rounded-2xl p-3.5 sm:p-4 space-y-2">
              <div className="flex items-center justify-between text-[12px]">
                <span className="font-bold text-[#17231C] flex items-center gap-1.5">
                  <KeyRound className="w-3.5 h-3.5 text-[#00C076]" /> Don&apos;t click links in DMs? Redeem a Claim Code
                </span>
              </div>
              <div className="flex gap-2 min-w-0">
                <input
                  type="text"
                  value={redeemInput}
                  onChange={(e) => setRedeemInput(e.target.value)}
                  placeholder="Paste Claim Code or Hush Link"
                  className="min-w-0 flex-1 bg-[#FFFFFF] border border-[#E2EBE6] focus:border-[#00C076] rounded-xl px-3 py-2 font-mono-tabular text-[12px] text-[#17231C] outline-none"
                />
                <button
                  type="submit"
                  className="px-3.5 py-2 rounded-xl bg-[#17231C] hover:bg-[#00C076] text-[#FFFFFF] text-[12px] font-bold shrink-0 transition-colors cursor-pointer"
                >
                  Redeem
                </button>
              </div>
              {redeemError && <p className="text-[11px] font-medium text-[#DC2626]">{redeemError}</p>}
            </form>
          </div>
        </div>
      </section>

      <section id="how-it-works" className="w-full border-t border-[#E2EBE6] bg-[#F9FCFA] py-14 sm:py-20 px-4 sm:px-8">
        <div className="max-w-[1160px] mx-auto space-y-12">
          <div className="max-w-2xl space-y-2">
            <span className="text-xs font-bold uppercase tracking-wider text-[#00C076]">Payout primitive for apps, operators &amp; agents</span>
            <h2 className="text-2xl sm:text-4xl font-extrabold tracking-[-0.03em] text-[#17231C]">
              Escrow settlement without upfront recipient addresses.
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="bg-[#FFFFFF] border border-[#E2EBE6] rounded-3xl p-6 space-y-3">
              <div className="text-xs font-bold uppercase tracking-wider text-[#788078]">Direct Address Transfer</div>
              <ul className="space-y-2.5 text-[14px] text-[#5C6661]">
                <li className="flex items-start gap-2.5"><XCircle className="w-4 h-4 text-[#DC2626] shrink-0 mt-0.5" /> Requires collecting and validating a recipient public key before sending</li>
                <li className="flex items-start gap-2.5"><XCircle className="w-4 h-4 text-[#DC2626] shrink-0 mt-0.5" /> Fresh wallets with 0 SOL cannot pay network fees to move or claim SPL tokens</li>
                <li className="flex items-start gap-2.5"><XCircle className="w-4 h-4 text-[#DC2626] shrink-0 mt-0.5" /> Irreversible once broadcast if the recipient never claims or loses access</li>
              </ul>
            </div>

            <div className="bg-[#FFFFFF] border-2 border-[#00C076] rounded-3xl p-6 space-y-3 shadow-xs">
              <div className="text-xs font-bold uppercase tracking-wider text-[#00C076]">HushSend Escrow Primitive</div>
              <ul className="space-y-2.5 text-[14px] text-[#17231C] font-medium">
                <li className="flex items-start gap-2.5"><Check className="w-4 h-4 text-[#00C076] shrink-0 mt-0.5" /> Locks SOL or USDC in a [&quot;hush_link&quot;, claim_pubkey] PDA with #fragment or HKDF-SHA256 keys</li>
                <li className="flex items-start gap-2.5"><Check className="w-4 h-4 text-[#00C076] shrink-0 mt-0.5" /> Gasless settlement via /api/claim into any Solana wallet or compatible exchange deposit</li>
                <li className="flex items-start gap-2.5"><Check className="w-4 h-4 text-[#00C076] shrink-0 mt-0.5" /> 0% HushSend platform fee on creation and recall (100% of unclaimed funds and PDA rent return to maker)</li>
              </ul>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
            {[
              { icon: Smartphone, title: "Gasless /api/claim", desc: "Recipients settle with 0 SOL behind program allowlists, simulation, and SQLite WAL relayer rate limits." },
              { icon: KeyRound, title: "Two-Channel Secrets", desc: "Split claim entropy across #2c.<secretA> and an out-of-band Secret B combined client-side via HKDF-SHA256." },
              { icon: Building2, title: "Maker Recall & Expiry", desc: "Close unclaimed escrows anytime at /recall or after expires_at to recover 100% of funds and account rent." },
              { icon: Wallet, title: "TypeScript SDK (MIT)", desc: "Integrate programmatically via createHushLink() in src/lib/hush-links.ts or runnable agent scripts in examples/." },
            ].map((item) => {
              const Icon = item.icon;
              return (
                <div key={item.title} className="bg-[#FFFFFF] border border-[#E2EBE6] rounded-3xl p-5 space-y-2.5">
                  <div className="w-9 h-9 rounded-2xl bg-[#E7F7F0] text-[#00C076] flex items-center justify-center"><Icon className="w-4 h-4" /></div>
                  <h3 className="text-[16px] font-bold text-[#17231C]">{item.title}</h3>
                  <p className="text-[13px] text-[#5C6661] leading-relaxed">{item.desc}</p>
                </div>
              );
            })}
          </div>
        </div>
      </section>
    </div>
  );
}
