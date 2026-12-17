import Link from "next/link";
import { PROGRAM_ID, getExplorerAddressUrl } from "@/lib/hush-links";

const SDK_SNIPPET = `import { createHushClient, type LinkSigner } from "@hushsend/sdk";

const client = createHushClient({
  rpcUrl: "https://api.devnet.solana.com",
  signer: walletSigner, // { publicKey, signTransaction }
  relayerUrl: "/api/claim",
  baseUrl: "https://hushsend.site",
});

// 1. Lock SOL or USDC in a non-custodial Anchor PDA escrow
const created = await client.create({
  asset: "SOL",
  amount: "0.25",
  ttlSeconds: 3600,
  mode: "two_channel",
});

// 2. Recipient settles with 0 SOL (relayer sponsors network fees)
const claimed = await client.claim({
  claimUrl: created.claimUrl,
  recipient: recipientPublicKey,
  secretB: created.secretB,
});`;

const CAPABILITIES = [
  {
    title: "Anchor Escrow Program",
    body: "Minimal, permissionless PDA vaults derived from [\"hush_link\", claim_pubkey]. Unclaimed funds and unused ATA rent reserves return 100% to the maker on recall or expiry.",
    tag: "On-chain",
  },
  {
    title: "TypeScript SDK (@hushsend/sdk)",
    body: "Create, claim, and recall single or batched payouts with deterministic PDA derivation, idempotent resume, and typed HushRelayerError handling.",
    tag: "npm package",
  },
  {
    title: "Claim Links & Two-Channel Codes",
    body: "Secrets live strictly in the URL #fragment (never sent to HTTP servers) or split across #2c.<secretA> + Secret B via HKDF-SHA256 for DM-safe distribution.",
    tag: "Client-side auth",
  },
  {
    title: "Batch Payouts & Bulk Recall",
    body: "Pack multi-recipient payouts across legacy (1,232B) or opt-in v1 (4,096B) transactions using client.createBatch() and sweep unclaimed escrows with recallBatch().",
    tag: "High-throughput",
  },
  {
    title: "MCP Server (@hushsend/mcp-server)",
    body: "Built for AI agents and automated payout workflows. Let agents issue escrow-backed bounties and rewards programmatically without custodial key pools.",
    tag: "Agent-ready",
  },
  {
    title: "0% Protocol Fee",
    body: "0% fee across creation, claiming, recall, and self-hosted deployments. Network fees on claims are sponsored by the relayer; SPL senders front a refundable ATA rent reserve.",
    tag: "Open-source MIT",
  },
];

const STEPS = [
  {
    step: "01",
    title: "Create Escrow",
    body: "Generate an ephemeral Ed25519 claim keypair client-side and lock SOL or USDC inside a deterministic Anchor PDA vault.",
  },
  {
    step: "02",
    title: "Deliver Credential",
    body: "Share the claim link (#fragment) or pasteable two-channel Claim Code inside your app's authenticated inbox, DM, or agent workflow.",
  },
  {
    step: "03",
    title: "Settle with 0 SOL",
    body: "Recipients sign with claim_authority and settle into any Solana wallet or compatible exchange deposit address. The relayer sponsors claim network fees.",
  },
];

const SCENARIOS = [
  {
    title: "Contributor rewards",
    body: "Distribute bounties and contributor payments without collecting recipient wallet addresses beforehand.",
  },
  {
    title: "DAO and community payouts",
    body: "Create individual or batch payouts with built-in claim windows and full recall of unclaimed escrows.",
  },
  {
    title: "Automated payment workflows",
    body: "Give applications and AI agents a programmatic way to create, track, and settle payouts via SDK or MCP.",
  },
];

export default function HomePage() {
  const programId = PROGRAM_ID.toBase58();

  return (
    <div className="w-full flex flex-col">
      {/* Hero */}
      <section className="w-full max-w-[1160px] mx-auto px-4 sm:px-8 pt-14 sm:pt-24 pb-14 sm:pb-20">
        <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-[#E7F7F0] text-[#059669] text-[12px] font-semibold tracking-wide mb-6">
          <span className="w-1.5 h-1.5 rounded-full bg-[#00C076]" />
          Open-source Solana infrastructure • Devnet reference implementation
        </div>

        <h1 className="text-[36px] sm:text-[54px] font-extrabold tracking-[-0.04em] leading-[1.08] text-[#17231C] max-w-[780px]">
          Payout infrastructure for Solana applications<span className="text-[#00C076]">.</span>
        </h1>

        <p className="mt-5 text-[16px] sm:text-[19px] leading-[1.6] text-[#4A5550] max-w-[650px]">
          Escrow payouts via links and Claim Codes. Create, distribute, and recall non-custodial SOL and USDC payouts without collecting recipient wallet addresses upfront.
        </p>

        <div className="mt-8 flex flex-wrap items-center gap-3.5">
          <a
            href="https://github.com/jkt11/hush-links#typescript-sdk-quickstart-hushsendsdk"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center justify-center px-5 py-3 rounded-xl bg-[#17231C] text-white text-[14px] font-semibold hover:bg-[#00C076] transition-colors"
          >
            Explore the SDK ↗
          </a>
          <Link
            href="/demo"
            className="inline-flex items-center justify-center px-5 py-3 rounded-xl border border-[#E2EBE6] bg-[#FFFFFF] text-[#17231C] text-[14px] font-semibold hover:border-[#17231C] transition-colors"
          >
            Try reference app →
          </Link>
          <a
            href="https://github.com/jkt11/hush-links"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center justify-center px-4 py-3 text-[14px] font-medium text-[#4A5550] hover:text-[#17231C] transition-colors"
          >
            View on GitHub ↗
          </a>
        </div>

        <div className="mt-10 flex flex-wrap items-center gap-x-6 gap-y-2 text-[13px] font-medium text-[#5C6661]">
          <span>Anchor Program</span>
          <span className="text-[#C8D5CE]">•</span>
          <span>TypeScript SDK</span>
          <span className="text-[#C8D5CE]">•</span>
          <span>Batch Payouts</span>
          <span className="text-[#C8D5CE]">•</span>
          <span>Claim Codes</span>
          <span className="text-[#C8D5CE]">•</span>
          <span>MCP Server</span>
          <span className="text-[#C8D5CE]">•</span>
          <span className="text-[#17231C] font-semibold">0% Protocol Fee</span>
        </div>
      </section>

      {/* Code Example */}
      <section className="w-full border-y border-[#E2EBE6] bg-[#F9FCFA] py-14 sm:py-18">
        <div className="max-w-[1160px] mx-auto px-4 sm:px-8 grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          <div className="lg:col-span-5 space-y-4">
            <h2 className="text-[24px] sm:text-[28px] font-bold tracking-[-0.03em] text-[#17231C]">
              Headless payout rail, live in minutes
            </h2>
            <p className="text-[15px] leading-[1.65] text-[#4A5550]">
              Plug HushSend into an existing app, forum, marketplace, or AI agent. Your app keeps user accounts and notifications; HushSend handles non-custodial escrow and relayer-sponsored settlement so recipients never need SOL to claim.
            </p>
            <div className="pt-2 space-y-2 text-[13px] text-[#5C6661]">
              <div className="font-mono bg-[#FFFFFF] border border-[#E2EBE6] rounded-lg px-3.5 py-2.5 text-[#17231C] overflow-x-auto">
                npm install @hushsend/sdk @solana/web3.js @solana/spl-token
              </div>
              <p>
                Devnet Program ID:{" "}
                <a
                  href={getExplorerAddressUrl(programId)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-mono text-[#17231C] underline hover:text-[#00C076] break-all"
                >
                  {programId}
                </a>
              </p>
            </div>
          </div>

          <div className="lg:col-span-7">
            <div className="rounded-2xl border border-[#E2EBE6] bg-[#17231C] text-[#E7F7F0] overflow-hidden shadow-sm">
              <div className="flex items-center justify-between px-4 py-2.5 border-b border-white/10 text-[12px] font-mono text-white/60">
                <span>payout.ts</span>
                <span>@hushsend/sdk</span>
              </div>
              <pre className="p-4 sm:p-5 text-[12.5px] sm:text-[13px] leading-[1.6] font-mono overflow-x-auto">
                <code>{SDK_SNIPPET}</code>
              </pre>
            </div>
          </div>
        </div>
      </section>

      {/* How It Works */}
      <section className="w-full max-w-[1160px] mx-auto px-4 sm:px-8 py-14 sm:py-20">
        <div className="mb-10">
          <h2 className="text-[24px] sm:text-[30px] font-bold tracking-[-0.03em] text-[#17231C]">
            How it works
          </h2>
          <p className="mt-2 text-[15px] text-[#5C6661]">
            Recipient-identity agnostic by design: no emails, handles, or phone numbers stored on-chain.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {STEPS.map((item) => (
            <div
              key={item.step}
              className="rounded-2xl border border-[#E2EBE6] bg-[#FFFFFF] p-6"
            >
              <span className="font-mono text-[12px] font-semibold text-[#00C076]">
                STEP {item.step}
              </span>
              <h3 className="mt-2 text-[18px] font-bold text-[#17231C]">
                {item.title}
              </h3>
              <p className="mt-2 text-[14px] leading-[1.6] text-[#4A5550]">
                {item.body}
              </p>
            </div>
          ))}
        </div>
      </section>

      {/* Capabilities */}
      <section className="w-full border-t border-[#E2EBE6] bg-[#F9FCFA] py-14 sm:py-20">
        <div className="max-w-[1160px] mx-auto px-4 sm:px-8">
          <div className="mb-10">
            <h2 className="text-[24px] sm:text-[30px] font-bold tracking-[-0.03em] text-[#17231C]">
              Developer capabilities
            </h2>
            <p className="mt-2 text-[15px] text-[#5C6661]">
              Everything needed to ship non-custodial payouts without building escrow or relayer infrastructure from scratch.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {CAPABILITIES.map((cap) => (
              <div
                key={cap.title}
                className="rounded-2xl border border-[#E2EBE6] bg-[#FFFFFF] p-5 flex flex-col justify-between"
              >
                <div>
                  <span className="inline-block text-[11px] font-semibold uppercase tracking-wider text-[#059669] bg-[#E7F7F0] px-2.5 py-0.5 rounded-full">
                    {cap.tag}
                  </span>
                  <h3 className="mt-3 text-[16px] font-bold text-[#17231C]">
                    {cap.title}
                  </h3>
                  <p className="mt-2 text-[13.5px] leading-[1.6] text-[#4A5550]">
                    {cap.body}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Intended Use Cases + Reference App CTA */}
      <section className="w-full max-w-[1160px] mx-auto px-4 sm:px-8 py-14 sm:py-20">
        <div className="mb-8">
          <h2 className="text-[24px] sm:text-[30px] font-bold tracking-[-0.03em] text-[#17231C]">
            Built for apps, operators & agents
          </h2>
          <p className="mt-2 text-[15px] text-[#5C6661]">
            Intended application scenarios for HushSend&apos;s escrow payout primitive.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-5 mb-10">
          {SCENARIOS.map((s) => (
            <div
              key={s.title}
              className="rounded-2xl border border-[#E2EBE6] bg-[#FFFFFF] p-6"
            >
              <h3 className="text-[16px] font-bold text-[#17231C]">{s.title}</h3>
              <p className="mt-2 text-[14px] leading-[1.6] text-[#4A5550]">
                {s.body}
              </p>
            </div>
          ))}
        </div>

        <div className="rounded-2xl border border-[#E2EBE6] bg-[#F9FCFA] p-6 sm:p-8 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-6">
          <div className="max-w-[600px]">
            <h3 className="text-[18px] sm:text-[20px] font-bold text-[#17231C]">
              Try the working Devnet reference app
            </h3>
            <p className="mt-1.5 text-[14px] leading-[1.6] text-[#5C6661]">
              Test the end-to-end escrow creation, Claim Code, and recall lifecycle directly in your browser at{" "}
              <code className="font-mono text-[#17231C]">hushsend.site/demo</code>.
            </p>
          </div>
          <div className="flex flex-wrap gap-3 shrink-0">
            <Link
              href="/demo"
              className="inline-flex items-center justify-center px-5 py-3 rounded-xl bg-[#00C076] text-[#FFFFFF] text-[14px] font-semibold hover:bg-[#059669] transition-colors"
            >
              Open /demo →
            </Link>
            <Link
              href="/recall"
              className="inline-flex items-center justify-center px-5 py-3 rounded-xl border border-[#E2EBE6] bg-[#FFFFFF] text-[#17231C] text-[14px] font-semibold hover:border-[#17231C] transition-colors"
            >
              Recall Escrow
            </Link>
          </div>
        </div>
      </section>
    </div>
  );
}
