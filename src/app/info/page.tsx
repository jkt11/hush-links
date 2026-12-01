import React from "react";
import { KeyRound, Lock, RotateCcw, ShieldCheck } from "lucide-react";

const PILLARS = [
  {
    icon: ShieldCheck,
    title: "1. Non-Custodial Escrow: We Never Hold Your Funds",
    body: "When you create a Hush Link, your funds are locked inside an independent smart-contract vault on Solana rather than a company bank account or custodial wallet. Nobody at HushSend can freeze, redirect, or withdraw your money.",
  },
  {
    icon: KeyRound,
    title: "2. Private Link Keys That Stay in Your Browser",
    body: "The secret key required to unlock a Hush Link lives strictly in the link fragment after the # symbol. Web browsers never send that part of a link to our servers, meaning only the people you share the link with can claim it.",
  },
  {
    icon: Lock,
    title: "3. Optional 4-Digit PIN & Gasless Delivery",
    body: "Add an optional 4-digit PIN for extra protection when sharing links over chat or email. Even if someone intercepts the link, the vault stays locked without your PIN, and when claimed, HushSend covers the network gas so your recipient never needs SOL.",
  },
  {
    icon: RotateCcw,
    title: "4. Instant Sender Recall & Auto-Expiry",
    body: "Sent a link to the wrong person or left unclaimed? You can cancel any unclaimed link anytime from the Recall page to get 100% of your funds back immediately, or let it automatically expire back to your wallet.",
  },
];

export default function InfoPage() {
  return (
    <div className="max-w-3xl w-full mx-auto px-4 sm:px-6 py-12 sm:py-16 space-y-10">
      <div className="space-y-2.5 max-w-xl">
        <span className="inline-flex px-3 py-1 rounded-full bg-[#E7F7F0] text-[#00C076] text-xs font-bold">Security &amp; Trust</span>
        <h1 className="text-3xl sm:text-4xl font-extrabold tracking-[-0.03em] text-[#17231C]">Built so you stay in control.</h1>
        <p className="text-[15px] text-[#5C6661] leading-relaxed">
          HushSend combines bank-grade link simplicity with self-custodial protection on Solana.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-5">
        {PILLARS.map((item) => {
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
