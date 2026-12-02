"use client";

import React, { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { Transaction, VersionedTransaction } from "@solana/web3.js";
import QRCode from "react-qr-code";
import {
  ArrowRight, AtSign, Building2, Check, Copy, CreditCard, ExternalLink,
  KeyRound, Link2, Lock, ShieldCheck, Smartphone, Sparkles, Wallet, XCircle,
} from "lucide-react";
import {
  AssetKind, buildCreateSolLinkIx, buildCreateSplLinkIx, calculateProtocolFee,
  computeSaltedPinHash, formatAssetAmount, generateLinkSecret, parseAssetAmount,
  deriveHushLinkPda,
  keypairFromFragmentSecret,
} from "@/lib/hush-links";

const RECEIVER_CHANNELS = [
  { icon: Smartphone, label: "Instant Browser Wallet", tag: "Live" },
  { icon: Wallet, label: "Solana Wallet", tag: "Live" },
  { icon: Building2, label: "Exchange Deposit", tag: "Live" },
  { icon: AtSign, label: "X / Social Handle", tag: "Planned" },
  { icon: CreditCard, label: "Off-Ramp Widget", tag: "Roadmap" },
];

const EXPIRY_OPTIONS = [
  { label: "24h", seconds: 86400 },
  { label: "7d", seconds: 604800 },
  { label: "30d", seconds: 2592000 },
];

export default function HomePage() {
  const router = useRouter();
  const { connection } = useConnection();
  const { publicKey, wallet, sendTransaction, signTransaction, connected } = useWallet();
  const [asset, setAsset] = useState<AssetKind>("SOL");
  const [amountInput, setAmountInput] = useState("0.1");
  const [expirySeconds, setExpirySeconds] = useState(604800);
  const [usePin, setUsePin] = useState(false);
  const [pin, setPin] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitStage, setSubmitStage] = useState("Locking Escrow...");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<"url" | "code" | null>(null);
  const [redeemInput, setRedeemInput] = useState("");
  const [redeemError, setRedeemError] = useState<string | null>(null);
  const [createdLink, setCreatedLink] = useState<{
    url: string; code: string; pda: string; signature: string; amountDisplay: string; hasPin: boolean;
  } | null>(null);

  const parsedAmount = useMemo(() => parseAssetAmount(amountInput, asset), [amountInput, asset]);
  const { fee, net } = useMemo(() => calculateProtocolFee(parsedAmount, asset), [parsedAmount, asset]);
  const minAmount = asset === "SOL" ? BigInt(10_000_000) : BigInt(1_000_000);

  async function handleCreateLink(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!connected || !publicKey) return setError("Connect a devnet wallet in the card first.");
    if (parsedAmount < minAmount) return setError(asset === "SOL" ? "Minimum 0.01 SOL" : "Minimum 1.00 USDC");
    if (usePin && !/^\d{4}$/.test(pin)) return setError("Release PIN must be 4 digits.");

    setSubmitting(true);
    setSubmitStage("Preparing Escrow...");
    try {
      const { secretBase58, claimKeypair, linkPda } = generateLinkSecret();
      const expiresAt = Math.floor(Date.now() / 1000) + expirySeconds;
      const pinHash = usePin ? await computeSaltedPinHash(claimKeypair.publicKey, pin) : null;
      const ix = asset === "SOL"
        ? buildCreateSolLinkIx({ maker: publicKey, claimPubkey: claimKeypair.publicKey, amount: parsedAmount, expiresAt, pinHash })
        : buildCreateSplLinkIx({ maker: publicKey, claimPubkey: claimKeypair.publicKey, amount: parsedAmount, expiresAt, pinHash });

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
      let signature: string;
      if (signTransaction) {
        setSubmitStage("Sign in Wallet...");
        const signed = await Promise.race([
          signTransaction(tx),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("Mobile browser wallet bridge timed out. Open hushsend.site inside Phantom or Solflare's built-in browser to sign directly.")),
              30_000
            )
          ),
        ]);
        setSubmitStage("Broadcasting to Devnet...");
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
        url: `${origin}/c/${linkPda.toBase58()}#${secretBase58}`,
        code: secretBase58,
        pda: linkPda.toBase58(),
        signature,
        amountDisplay: `${formatAssetAmount(parsedAmount, asset)} ${asset}`,
        hasPin: usePin,
      });
    } catch (err: unknown) {
      const anyErr = err as { name?: string; message?: string; error?: { message?: string } };
      const rawMsg = anyErr?.error?.message || anyErr?.message || String(err);
      const label = anyErr?.name && anyErr.name !== "Error" ? `[${anyErr.name}] ` : "";
      setError(
        rawMsg.includes("InvalidAccountForFee")
          ? "Wallet has 0 Devnet SOL to pay transaction and escrow rent fees."
          : label + (rawMsg || "Failed to create Hush Link.")
      );
    } finally {
      setSubmitting(false);
    }
  }

  function handleRedeemCode(e: React.FormEvent) {
    e.preventDefault();
    setRedeemError(null);
    const trimmed = redeemInput.trim();
    if (!trimmed) return;
    const hashPart = trimmed.includes("#") ? trimmed.split("#")[1] : trimmed;
    const kp = keypairFromFragmentSecret(hashPart);
    if (!kp) {
      setRedeemError("Enter a valid Claim Code or Hush Link.");
      return;
    }
    const [derivedPda] = deriveHushLinkPda(kp.publicKey);
    router.push(`/c/${derivedPda.toBase58()}#${hashPart}`);
  }

  return (
    <div className="w-full flex flex-col">
      <section className="relative w-full overflow-hidden pt-8 pb-16 sm:pt-12 sm:pb-24 bg-[#FFFFFF]">
        <div aria-hidden="true" className="pointer-events-none absolute top-4 right-[-15%] lg:right-[4%] w-[320px] h-[320px] sm:w-[540px] sm:h-[540px] rounded-full bg-[#E7F7F0]/85 blur-2xl" />

        <div className="relative max-w-[1160px] mx-auto px-4 sm:px-8">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-10 items-center">
            <div className="min-w-0 lg:col-span-6 space-y-5">
              <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#E7F7F0] text-[#17231C] text-xs font-semibold">
                <Sparkles className="w-3.5 h-3.5 text-[#00C076] shrink-0" />
                <span>Pay-by-Link Escrow on Solana • Devnet Preview</span>
              </div>

              <h1 className="text-[31px] sm:text-[48px] lg:text-[54px] font-extrabold tracking-[-0.035em] text-[#17231C] leading-[1.08]">
                Send money to anyone. They{" "}
                <span className="italic font-extrabold text-[#00C076]">don&apos;t need</span>{" "}
                a wallet.
              </h1>

              <p className="text-[15px] sm:text-[17px] text-[#5C6661] leading-[1.6] max-w-[490px]">
                Send a link or a <strong className="font-semibold text-[#17231C]">Claim Code</strong> in Telegram, WhatsApp, an X DM, or email. Cautious recipients can bookmark this site and paste the code without clicking links, with no seed phrases, no app installs, and <strong className="font-semibold text-[#17231C]">0 SOL needed for gas</strong>.
              </p>

              <div className="pt-1 space-y-2.5">
                <div className="text-xs font-bold uppercase tracking-wider text-[#788078]">
                  Where your recipient can settle:
                </div>
                <div className="flex flex-wrap gap-2">
                  {RECEIVER_CHANNELS.map((ch) => {
                    const Icon = ch.icon;
                    const isLive = ch.tag === "Live";
                    return (
                      <span key={ch.label} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-[#E2EBE6] bg-[#F9FCFA] text-[12px] font-semibold text-[#17231C]">
                        <Icon className="w-3.5 h-3.5 text-[#00C076] shrink-0" />
                        <span>{ch.label}</span>
                        <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${isLive ? "bg-[#E7F7F0] text-[#00C076]" : "bg-[#F3F4F6] text-[#5C6661]"}`}>
                          {ch.tag}
                        </span>
                      </span>
                    );
                  })}
                </div>
              </div>
            </div>

            <div className="min-w-0 w-full lg:col-span-6">
              {!createdLink ? (
                <form onSubmit={handleCreateLink} className="w-full bg-[#FFFFFF] border border-[#E2EBE6] rounded-3xl p-4 sm:p-7 space-y-5 shadow-[0_20px_50px_-15px_rgba(23,35,28,0.10)]">
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-[#E2EBE6]">
                    <span className="flex items-center gap-2 text-[13px] font-semibold text-[#17231C]">
                      <ShieldCheck className="w-4 h-4 text-[#00C076] shrink-0" /> Sender Wallet (Devnet)
                    </span>
                    <WalletMultiButton />
                  </div>

                  <div className="space-y-2">
                    <label className="text-[12px] font-semibold text-[#5C6661]">Asset &amp; Amount</label>
                    <div className="flex items-stretch gap-2 min-w-0">
                      <div className="flex shrink-0 bg-[#F4FAF6] border border-[#E2EBE6] rounded-2xl p-1">
                        {(["SOL", "USDC"] as AssetKind[]).map((item) => (
                          <button key={item} type="button" onClick={() => { setAsset(item); setAmountInput(item === "SOL" ? "0.1" : "5"); }}
                            className={`px-3 sm:px-4 py-2 rounded-xl text-[13px] font-bold transition-colors cursor-pointer ${
                              asset === item ? "bg-[#00C076] text-[#FFFFFF] shadow-xs" : "text-[#5C6661] hover:text-[#17231C]"
                            }`}>
                            {item}
                          </button>
                        ))}
                      </div>
                      <input type="text" inputMode="decimal" value={amountInput} onChange={(e) => setAmountInput(e.target.value)}
                        className="min-w-0 flex-1 bg-[#F9FCFA] border border-[#E2EBE6] focus:border-[#00C076] rounded-2xl px-3.5 py-2 text-right font-mono-tabular text-lg sm:text-xl font-bold text-[#17231C] outline-none" />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="space-y-1.5">
                      <label className="text-[12px] font-semibold text-[#5C6661]">Auto-Expiry</label>
                      <div className="grid grid-cols-3 gap-1 bg-[#F4FAF6] border border-[#E2EBE6] rounded-2xl p-1">
                        {EXPIRY_OPTIONS.map((o) => (
                          <button key={o.seconds} type="button" onClick={() => setExpirySeconds(o.seconds)}
                            className={`py-1.5 rounded-xl text-[12px] font-semibold cursor-pointer ${
                              expirySeconds === o.seconds ? "bg-[#FFFFFF] text-[#00C076] shadow-xs" : "text-[#5C6661]"
                            }`}>
                            {o.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <label className="text-[12px] font-semibold text-[#5C6661] flex items-center gap-1">
                          <Lock className="w-3.5 h-3.5 text-[#00C076]" /> 4-Digit PIN
                        </label>
                        <button type="button" onClick={() => { setUsePin(!usePin); setPin(""); }}
                          className="text-[12px] font-semibold text-[#00C076] hover:underline cursor-pointer">
                          {usePin ? "Remove" : "+ Add PIN"}
                        </button>
                      </div>
                      {usePin ? (
                        <input type="text" inputMode="numeric" maxLength={4} value={pin}
                          onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 4))} placeholder="4829"
                          className="w-full bg-[#F9FCFA] border border-[#00C076] rounded-2xl px-3 py-1.5 font-mono-tabular font-bold text-center tracking-[0.35em] outline-none" />
                      ) : (
                        <div className="bg-[#F9FCFA] border border-[#E2EBE6] rounded-2xl py-2 text-[12px] text-[#5C6661] text-center">No PIN required</div>
                      )}
                    </div>
                  </div>

                  <div className="bg-[#F4FAF6] border border-[#E2EBE6] rounded-2xl p-3.5 sm:p-4 space-y-1.5 text-[12px] sm:text-[13px]">
                    <div className="flex justify-between gap-2 text-[#5C6661]">
                      <span>Gasless Relayer Fee (0.30%)</span>
                      <span className="font-mono-tabular font-medium shrink-0">{formatAssetAmount(fee, asset)} {asset}</span>
                    </div>
                    <div className="flex justify-between gap-2 font-bold text-[#17231C]">
                      <span>Recipient Receives (0 SOL Gas)</span>
                      <span className="font-mono-tabular text-[#00C076] shrink-0">{formatAssetAmount(net, asset)} {asset}</span>
                    </div>
                  </div>

                  {error && <div className="p-3 rounded-2xl bg-[#FEF2F2] border border-[#FECACA] text-[13px] font-medium text-[#DC2626]">{error}</div>}

                  <button type="submit" disabled={submitting || !connected}
                    className="w-full py-3.5 sm:py-4 rounded-full bg-[#00C076] hover:bg-[#16C784] disabled:opacity-45 text-[#FFFFFF] font-bold text-[14px] sm:text-[15px] flex items-center justify-center gap-2 shadow-[0_10px_24px_-6px_rgba(0,192,118,0.5)] transition-all cursor-pointer">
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
                    <a href={`https://explorer.solana.com/tx/${createdLink.signature}?cluster=devnet`} target="_blank" rel="noopener noreferrer" className="text-[#5C6661] hover:text-[#00C076] font-semibold flex items-center gap-1">Explorer <ExternalLink className="w-3.5 h-3.5" /></a>
                  </div>
                  <div className="bg-[#F9FCFA] border border-[#E2EBE6] p-4 rounded-2xl w-fit mx-auto"><QRCode value={createdLink.url} size={140} /></div>
                  <div className="space-y-2">
                    <div className="flex gap-2 min-w-0">
                      <input type="text" readOnly value={createdLink.url} className="min-w-0 flex-1 bg-[#F9FCFA] border border-[#E2EBE6] rounded-2xl px-3 py-2.5 font-mono-tabular text-[12px] text-[#17231C] outline-none" />
                      <button type="button" onClick={() => { navigator.clipboard.writeText(createdLink.url); setCopied("url"); setTimeout(() => setCopied(null), 2000); }}
                        className="px-4 py-2.5 rounded-2xl bg-[#00C076] text-[#FFFFFF] text-[13px] font-bold flex items-center gap-1.5 shrink-0 cursor-pointer">
                        {copied === "url" ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />} {copied === "url" ? "Copied Link" : "Copy Link"}
                      </button>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-[#F4FAF6] border border-[#E2EBE6] text-[12px]">
                      <span className="text-[#5C6661] truncate">No-link mode: <strong className="font-mono-tabular text-[#17231C]">{createdLink.code.slice(0, 10)}...</strong></span>
                      <button type="button" onClick={() => { navigator.clipboard.writeText(createdLink.code); setCopied("code"); setTimeout(() => setCopied(null), 2000); }}
                        className="font-bold text-[#00C076] hover:underline flex items-center gap-1 shrink-0 cursor-pointer">
                        {copied === "code" ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                        {copied === "code" ? "Copied Code" : "Copy Claim Code"}
                      </button>
                    </div>
                  </div>
                  {createdLink.hasPin && (
                    <div className="p-3 rounded-2xl bg-[#FFFBEB] border border-[#FDE68A] text-[12px] font-medium text-[#B45309] flex items-center gap-2">
                      <KeyRound className="w-4 h-4 shrink-0" /> Share the 4-digit PIN separately, funds stay locked without it.
                    </div>
                  )}
                  <div className="flex justify-between pt-3 border-t border-[#E2EBE6] text-[12px] text-[#5C6661]">
                    <span className="font-mono-tabular">PDA: {createdLink.pda.slice(0, 6)}...{createdLink.pda.slice(-6)}</span>
                    <button type="button" onClick={() => { setCreatedLink(null); setPin(""); }} className="font-bold text-[#00C076] hover:underline cursor-pointer">Create another →</button>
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
                  <button type="submit" className="px-3.5 py-2 rounded-xl bg-[#17231C] hover:bg-[#00C076] text-[#FFFFFF] text-[12px] font-bold shrink-0 transition-colors cursor-pointer">
                    Redeem
                  </button>
                </div>
                {redeemError && <p className="text-[11px] font-medium text-[#DC2626]">{redeemError}</p>}
              </form>
            </div>
          </div>
        </div>
      </section>

      <section id="how-it-works" className="w-full border-t border-[#E2EBE6] bg-[#F9FCFA] py-14 sm:py-20 px-4 sm:px-8">
        <div className="max-w-[1160px] mx-auto space-y-12">
          <div className="max-w-2xl space-y-2">
            <span className="text-xs font-bold uppercase tracking-wider text-[#00C076]">Built for everyday recipients</span>
            <h2 className="text-2xl sm:text-4xl font-extrabold tracking-[-0.03em] text-[#17231C]">
              Why Hush Links beat asking for a wallet address.
            </h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="bg-[#FFFFFF] border border-[#E2EBE6] rounded-3xl p-6 space-y-3">
              <div className="text-xs font-bold uppercase tracking-wider text-[#788078]">Normal Crypto Transfer</div>
              <ul className="space-y-2.5 text-[14px] text-[#5C6661]">
                <li className="flex items-start gap-2.5"><XCircle className="w-4 h-4 text-[#DC2626] shrink-0 mt-0.5" /> Recipient must download a wallet app &amp; save a 12-word seed phrase first</li>
                <li className="flex items-start gap-2.5"><XCircle className="w-4 h-4 text-[#DC2626] shrink-0 mt-0.5" /> One typo in a 44-character address permanently destroys funds</li>
                <li className="flex items-start gap-2.5"><XCircle className="w-4 h-4 text-[#DC2626] shrink-0 mt-0.5" /> Stuck with USDC but 0 SOL for network gas fees</li>
              </ul>
            </div>

            <div className="bg-[#FFFFFF] border-2 border-[#00C076] rounded-3xl p-6 space-y-3 shadow-xs">
              <div className="text-xs font-bold uppercase tracking-wider text-[#00C076]">HushSend Pay-by-Link</div>
              <ul className="space-y-2.5 text-[14px] text-[#17231C] font-medium">
                <li className="flex items-start gap-2.5"><Check className="w-4 h-4 text-[#00C076] shrink-0 mt-0.5" /> Send instantly via any chat, DM, or QR code, recipient needs zero setup</li>
                <li className="flex items-start gap-2.5"><Check className="w-4 h-4 text-[#00C076] shrink-0 mt-0.5" /> Recallable by sender anytime until claimed + optional 4-digit PIN lock</li>
                <li className="flex items-start gap-2.5"><Check className="w-4 h-4 text-[#00C076] shrink-0 mt-0.5" /> Gasless claim straight to Instant Browser Wallet, Solana Wallet, or Exchange Deposit</li>
              </ul>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
            {[
              { icon: Smartphone, title: "Instant Browser Wallet", desc: "Creates a self-custodial Solana wallet right in Safari/Chrome with 0 SOL needed." },
              { icon: Building2, title: "Exchanges & Wallets", desc: "Settle directly to compatible Binance, Luno, Coinbase, Phantom, or Solflare addresses with zero gas." },
              { icon: AtSign, title: "X Handle Routing (Planned)", desc: "Send tips, bounties, and payouts directly to an @handle verified via X OAuth claim routing." },
              { icon: CreditCard, title: "Modular Off-Ramps (Roadmap)", desc: "Architected to plug into licensed third-party off-ramp widgets for local fiat cash-out." },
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
