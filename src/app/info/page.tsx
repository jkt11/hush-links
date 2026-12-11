import React from "react";
import { Fingerprint, KeyRound, Lock, RotateCcw, ShieldCheck } from "lucide-react";
import { PROGRAM_ID } from "@/lib/hush-links";

export default function InfoPage() {
  const programIdStr = PROGRAM_ID.toBase58();
  const pillars = [
    {
      icon: ShieldCheck,
      title: "1. Non-Custodial PDA Escrow",
      body: `Funds lock inside a hush_links PDA derived from ["hush_link", claim_pubkey] on Solana (Program ID ${programIdStr}). Neither the frontend nor the relayer holds custody or can freeze or redirect escrowed SOL or USDC.`,
    },
    {
      icon: KeyRound,
      title: "2. Client-Side Fragment & Two-Channel Keys",
      body: "Standard links keep the ephemeral Ed25519 claim secret strictly in the URL #fragment, which browsers never send over HTTP. Two-Channel mode splits entropy across #2c.<secretA> and an out-of-band Secret B combined client-side via HKDF-SHA256.",
    },
    {
      icon: Lock,
      title: "3. Guarded Gasless Relayer (/api/claim)",
      body: "Recipients settle into any Solana wallet or compatible exchange deposit address with 0 SOL. /api/claim enforces program and discriminator allowlists, blocks relayer authority abuse, simulates execution, and bounds spend via solana-relayer-guard (SQLite WAL).",
    },
    {
      icon: RotateCcw,
      title: "4. Maker Recall, Expiry & Transparent Fees",
      body: "Creation and recall carry a 0% protocol fee: makers can close unclaimed links anytime at /recall (or anyone after expires_at) to recover 100% of funds and account rent. Claims carry a 0% protocol fee for now.",
    },
    {
      icon: Fingerprint,
      title: "5. Passkey Smart-Wallet Vaults (LazorKit V2)",
      body: "Recipients without an external wallet can receive into a deterministic passkey vault PDA, initialize the smart wallet lazily, send SOL or USDC via bounded session keys sponsored by /api/wallet/sponsor, and register a backup passkey authority—without storing raw private keys.",
    },
  ];
  const repoUrl = "https" + "://github.com/jkt11/hush-links";
  return (
    <div className="max-w-3xl w-full mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-10">
      <div className="space-y-2.5 max-w-2xl">
        <span className="inline-flex px-3 py-1 rounded-full bg-[#E7F7F0] text-[#00C076] text-xs font-bold">Architecture &amp; Security</span>
        <h1 className="text-3xl sm:text-4xl font-extrabold tracking-[-0.03em] text-[#17231C]">Non-custodial escrow and relayer invariants.</h1>
        <p className="text-[15px] text-[#5C6661] leading-relaxed">
          Open-source (MIT) payout infrastructure for applications, treasury operators, and AI agents on Solana. Review the full specification in <a href={repoUrl} target="_blank" rel="noreferrer" className="underline text-[#17231C] hover:text-[#00C076]">github.com/jkt11/hush-links</a> (README.md and SECURITY.md).
        </p>
      </div>

      <div className="grid grid-cols-1 gap-5">
        {pillars.map((item) => {
          const Icon = item.icon;
          return (
            <section key={item.title} className="bg-[#FFFFFF] border border-[#E2EBE6] rounded-3xl p-6 sm:p-7 space-y-2.5 shadow-xs">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-2xl bg-[#E7F7F0] text-[#00C076] flex items-center justify-center shrink-0">
                  <Icon className="w-4 h-4" />
                </div>
                <h2 className="text-[17px] font-bold text-[#17231C]">{item.title}</h2>
              </div>
              <p className="text-[14px] text-[#5C6661] leading-relaxed pl-12">{item.body}</p>
            </section>
          );
        })}
      </div>
    </div>
  );
}
