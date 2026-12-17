import { PROGRAM_ID, getExplorerAddressUrl } from "@/lib/hush-links";
import type { Metadata } from "next";
import { Plus_Jakarta_Sans, JetBrains_Mono } from "next/font/google";
import Link from "next/link";
import { SolanaWalletProvider } from "@/components/SolanaWalletProvider";
import "./globals.css";

const jakarta = Plus_Jakarta_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800"],
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-mono",
  weight: ["400", "500", "600"],
});

export const metadata: Metadata = {
  metadataBase: new URL("https://hushsend.site"),
  title: "hushsend. - Non-custodial Solana escrow payout infrastructure",
  description:
    "Open-source (MIT) non-custodial SOL and USDC escrow links and Claim Codes on Solana with relayer-sponsored 0-SOL claiming via /api/claim.",
  referrer: "no-referrer",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${jetbrainsMono.variable} scroll-smooth overflow-x-hidden`}>
      <body className={`${jakarta.className} min-h-screen w-full overflow-x-hidden flex flex-col bg-[#FFFFFF] text-[#17231C] antialiased selection:bg-[#E7F7F0] selection:text-[#00C076]`}>
        <SolanaWalletProvider>
          <header className="sticky top-0 z-40 w-full bg-[#FFFFFF]/95 backdrop-blur-md border-b border-[#E2EBE6]/70">
            <div className="max-w-[1160px] mx-auto px-4 sm:px-8 h-16 sm:h-20 flex items-center justify-between gap-3">
              <Link href="/" className="inline-flex items-center gap-2.5 font-extrabold tracking-[-0.04em] text-[22px] sm:text-[24px] text-[#17231C] select-none shrink-0">
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none" className="w-7 h-7 shrink-0" aria-hidden="true">
                  <rect x="7" y="18" width="33" height="28" rx="14" stroke="#17231C" strokeWidth="6" />
                  <path d="M23 32H55M45 22L55 32L45 42" stroke="#00C076" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span>hushsend<span className="text-[#00C076]">.</span></span>
              </Link>

              <nav className="flex items-center gap-3.5 sm:gap-8 text-[13px] sm:text-[14px] font-medium text-[#4A5550]">
                <a href="https://github.com/jkt11/hush-links#readme" target="_blank" rel="noreferrer" className="hover:text-[#17231C] transition-colors">Docs</a>
                <Link href="/demo" className="text-[#17231C] font-semibold hover:text-[#00C076] transition-colors">Demo</Link>
                <Link href="/info" className="hover:text-[#17231C] transition-colors">Security</Link>
                <a href="https://github.com/jkt11/hush-links" target="_blank" rel="noreferrer" className="hover:text-[#17231C] transition-colors">GitHub</a>
              </nav>
            </div>
          </header>

          <main className="flex-1 w-full flex flex-col">{children}</main>

          <footer className="w-full border-t border-[#E2EBE6] bg-[#F9FCFA] py-7 px-4 sm:px-8 text-[13px] text-[#5C6661]">
            <div className="max-w-[1160px] mx-auto flex flex-col sm:flex-row items-center justify-between gap-4 text-center sm:text-left">
              <div className="flex items-center gap-2.5">
                <span className="w-2 h-2 rounded-full bg-[#00C076] shrink-0" />
                <span>
                  Solana Devnet Reference Implementation • Escrow Program{" "}
                  <strong className="font-mono-tabular font-semibold text-[#17231C]">TwFG...PDak</strong> • <a href="https://github.com/jkt11/hush-links" target="_blank" rel="noreferrer" className="underline hover:text-[#17231C]">Open-Source SDK (MIT)</a>
                </span>
              </div>
              <div className="flex items-center gap-6 font-medium">
                <Link href="/recall" className="hover:text-[#00C076] transition-colors">Recall</Link>
                <Link href="/info" className="hover:text-[#00C076] transition-colors">Security Model</Link>
                <a href={getExplorerAddressUrl(PROGRAM_ID.toBase58())} target="_blank" rel="noopener noreferrer" className="hover:text-[#00C076] transition-colors">Explorer</a>
              </div>
            </div>
          </footer>
        </SolanaWalletProvider>
      </body>
    </html>
  );
}
