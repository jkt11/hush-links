import assert from "node:assert/strict";
import test from "node:test";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import {
  HushRelayerError,
  PROGRAM_ID,
  createHushClient,
  deriveHushLinkPda,
} from "./hush-links";

function makeClaimContext(): {
  claimKeypair: Keypair;
  linkPda: PublicKey;
  claimUrl: string;
} {
  const claimKeypair = Keypair.generate();
  const [linkPda, bump] = deriveHushLinkPda(claimKeypair.publicKey);
  const fragment = bs58.encode(claimKeypair.secretKey);
  return {
    claimKeypair,
    linkPda,
    claimUrl: `https://hushsend.site/claim/${linkPda.toBase58()}#${fragment}`,
  };
}

function makeMockSolLinkAccount(
  maker: PublicKey,
  claimPubkey: PublicKey,
  bump: number,
  amountLamports = BigInt(10_000_000)
) {
  const data = Buffer.alloc(120);
  maker.toBuffer().copy(data, 8);
  claimPubkey.toBuffer().copy(data, 40);
  data[72] = 0; // SOL link (hasMint = false)
  data.writeBigUInt64LE(amountLamports, 73);
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 3600);
  data.writeBigInt64LE(expiresAt, 81);
  data[89] = bump;

  return {
    executable: false,
    owner: PROGRAM_ID,
    lamports: Number(amountLamports) + 1_000_000,
    data,
    rentEpoch: 0,
  };
}

test("createHushClient exposes methods, accepts rpcUrl, and enforces signer checks", async () => {
  const customRpc = "http://127.0.0.1:8899";
  const client = createHushClient({
    rpcUrl: customRpc,
    relayerUrl: "http://127.0.0.1:18080/api/claim",
  });

  assert.equal(typeof client.create, "function");
  assert.equal(typeof client.claim, "function");
  assert.equal(typeof client.recall, "function");
  assert.equal(typeof client.status, "function");
  assert.equal(client.connection.rpcEndpoint, customRpc);

  const signer = {
    publicKey: Keypair.generate().publicKey,
    async signTransaction<T>(tx: T): Promise<T> {
      return tx;
    },
  };

  await assert.rejects(
    () =>
      client.create({
        asset: "SOL",
        amount: "0.01",
      }),
    /requires a signer/
  );

  await assert.rejects(
    () =>
      client.recall({
        claimUrl: "https://hushsend.site/claim/11111111111111111111111111111111#deadbeef",
        signer,
      }),
    /Invalid claim secret/
  );

  const missingPda = Keypair.generate().publicKey;
  client.connection.getAccountInfo = async () => null;
  const status = await client.status(missingPda);
  assert.equal(status, null);
});

test("aborts stalled relayer response body after headers arrive", async () => {
  const originalFetch = globalThis.fetch;
  const fakeRelayer = Keypair.generate().publicKey.toBase58();
  const maker = Keypair.generate().publicKey;
  const { claimKeypair, claimUrl } = makeClaimContext();
  const [, bump] = deriveHushLinkPda(claimKeypair.publicKey);
  const mockAccount = makeMockSolLinkAccount(maker, claimKeypair.publicKey, bump);

  const connection = new Connection("http://127.0.0.1:8899", "confirmed");
  connection.getAccountInfo = async () => mockAccount;
  connection.getLatestBlockhash = async () => ({
    blockhash: "11111111111111111111111111111111",
    lastValidBlockHeight: 100,
  });

  globalThis.fetch = (async (
    _url: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const method = (init?.method || "GET").toUpperCase();
    if (method === "GET") {
      return new Response(
        JSON.stringify({ available: true, feePayer: fakeRelayer }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    const signal = init?.signal;
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"signature":"stalled'));
        if (signal) {
          signal.addEventListener(
            "abort",
            () => {
              controller.error(new DOMException("Aborted", "AbortError"));
            },
            { once: true }
          );
        }
      },
    });

    return new Response(stalledStream, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const client = createHushClient({
      connection,
      relayerUrl: "http://127.0.0.1:18081/api/claim",
      relayerTimeoutMs: 60,
    });
    const recipient = Keypair.generate().publicKey;

    await assert.rejects(
      () =>
        client.claim({
          claimUrl,
          recipient,
        }),
      (err: unknown) => {
        if (!(err instanceof HushRelayerError)) return false;
        assert.equal(err.code, "SUBMISSION_OUTCOME_UNKNOWN");
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("returns settled outcome if PDA closed after POST timeout, or throws SUBMISSION_OUTCOME_UNKNOWN if still open", async () => {
  const originalFetch = globalThis.fetch;
  const fakeRelayer = Keypair.generate().publicKey.toBase58();
  const maker = Keypair.generate().publicKey;
  const { claimKeypair, linkPda, claimUrl } = makeClaimContext();
  const [, bump] = deriveHushLinkPda(claimKeypair.publicKey);
  const openAccount = makeMockSolLinkAccount(maker, claimKeypair.publicKey, bump);
  const recipient = Keypair.generate().publicKey;

  globalThis.fetch = (async (
    _url: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const method = (init?.method || "GET").toUpperCase();
    if (method === "GET") {
      return new Response(
        JSON.stringify({ available: true, feePayer: fakeRelayer }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    throw new Error("socket hang up after broadcast");
  }) as typeof fetch;

  try {
    const settledConn = new Connection("http://127.0.0.1:8899", "confirmed");
    let getAccountCalls = 0;
    settledConn.getAccountInfo = async () => {
      getAccountCalls += 1;
      return getAccountCalls === 1 ? openAccount : null;
    };
    settledConn.getLatestBlockhash = async () => ({
      blockhash: "11111111111111111111111111111111",
      lastValidBlockHeight: 100,
    });

    const settledClient = createHushClient({
      connection: settledConn,
      relayerUrl: "http://127.0.0.1:18082/api/claim",
    });

    const settledResult = await settledClient.claim({ claimUrl, recipient });
    assert.equal(settledResult.gasless, true);
    assert.equal(settledResult.signature, "");
    assert.equal(settledResult.linkPda, linkPda.toBase58());

    const openConn = new Connection("http://127.0.0.1:8899", "confirmed");
    openConn.getAccountInfo = async () => openAccount;
    openConn.getLatestBlockhash = async () => ({
      blockhash: "11111111111111111111111111111111",
      lastValidBlockHeight: 100,
    });

    const openClient = createHushClient({
      connection: openConn,
      relayerUrl: "http://127.0.0.1:18082/api/claim",
    });

    await assert.rejects(
      () => openClient.claim({ claimUrl, recipient }),
      (err: unknown) => {
        if (!(err instanceof HushRelayerError)) return false;
        assert.equal(err.code, "SUBMISSION_OUTCOME_UNKNOWN");
        return true;
      }
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
