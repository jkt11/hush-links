import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { Keypair } from "@solana/web3.js";
import { createHushClient } from "@hushsend/sdk";

interface JsonRpcResponse {
  id?: number;
  result?: { content?: Array<{ type: string; text?: string }> };
  error?: { code: number; message: string };
}

function startMcpStdioClient(serverEntry: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [serverEntry], {
    stdio: ["pipe", "pipe", "inherit"],
    env,
  });

  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (val: JsonRpcResponse) => void; reject: (err: Error) => void }
  >();

  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as JsonRpcResponse;
    if (typeof msg.id === "number" && pending.has(msg.id)) {
      const waiter = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
      else waiter.resolve(msg);
    }
  });

  child.on("exit", (code) => {
    for (const [, waiter] of pending) {
      waiter.reject(new Error(`MCP server exited early with code ${code ?? 1}`));
    }
    pending.clear();
  });

  function send(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", (err) => {
        if (err) {
          pending.delete(id);
          reject(err);
        }
      });
    });
  }

  function notify(method: string, params?: Record<string, unknown>) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async function callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const res = await send("tools/call", { name, arguments: args });
    const text = res.result?.content?.[0]?.text;
    if (!text) throw new Error(`Tool ${name} returned empty content`);
    return JSON.parse(text) as T;
  }

  async function close() {
    rl.close();
    child.stdin.end();
    child.kill("SIGTERM");
  }

  return { send, notify, callTool, close };
}

async function main() {
  const payerPath = process.env.HUSHSEND_PAYER_KEYPAIR_PATH?.trim();
  if (!payerPath) {
    throw new Error("Set HUSHSEND_PAYER_KEYPAIR_PATH to a funded Devnet keypair JSON file.");
  }

  const rpcUrl = process.env.SOLANA_RPC_URL?.trim() || "https://api.devnet.solana.com";
  const baseUrl = process.env.HUSHSEND_BASE_URL?.trim() || "https://hushsend.site";
  const relayerUrl = process.env.HUSHSEND_RELAYER_URL?.trim() || `${baseUrl}/api/claim`;
  const amountUsdc = process.env.DEMO_AMOUNT_USDC?.trim() || "1.00";

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hushsend-demo-"));
  const stateDb = path.join(tempDir, "spend.sqlite");
  const serverEntry = path.resolve(process.cwd(), "packages/mcp-server/dist/index.js");
  const recipient = Keypair.generate();

  const mcp = startMcpStdioClient(serverEntry, {
    ...process.env,
    SOLANA_RPC_URL: rpcUrl,
    HUSHSEND_BASE_URL: baseUrl,
    HUSHSEND_RELAYER_URL: relayerUrl,
    HUSHSEND_MCP_STATE_DB: stateDb,
    HUSHSEND_MCP_MAX_PER_LINK_USDC: "5",
    HUSHSEND_MCP_MAX_SESSION_USDC: "10",
  });

  try {
    await mcp.send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "hushsend-devnet-demo", version: "0.1.0" },
    });
    mcp.notify("notifications/initialized");

    const health = await mcp.callTool<{ healthy: boolean; httpStatus: number }>(
      "check_relayer_health",
      {}
    );
    console.log("1. Relayer health:", JSON.stringify(health));
    if (!health.healthy) throw new Error(`Relayer unhealthy (HTTP ${health.httpStatus})`);

    const created = await mcp.callTool<{
      claimUrl: string;
      linkPda: string;
      amountUsdc: string;
      signature: string;
    }>("create_usdc_claim_link", { amountUsdc, ttlSeconds: 900 });
    console.log("2. Created claim link:", JSON.stringify(created));

    const beforeClaim = await mcp.callTool<{ status: string; amount: string }>(
      "verify_claim_link",
      { linkOrPda: created.claimUrl }
    );
    console.log("3. Pre-claim status:", JSON.stringify(beforeClaim));

    const claimClient = createHushClient({ rpcUrl, baseUrl, relayerUrl });
    const claimed = await claimClient.claim({
      claimUrl: created.claimUrl,
      recipient: recipient.publicKey,
    });
    console.log("4. Gasless claim completed:", recipient.publicKey.toBase58(), JSON.stringify(claimed, (_, v) => typeof v === "bigint" ? v.toString() : v));

    const afterClaim = await mcp.callTool<{ status: string }>("verify_claim_link", {
      linkOrPda: created.linkPda,
    });
    console.log("5. Post-claim status:", JSON.stringify(afterClaim));
  } finally {
    await mcp.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("Demo failed:", err);
  process.exit(1);
});
