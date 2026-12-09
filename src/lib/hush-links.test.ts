import assert from "node:assert/strict";
import test from "node:test";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import {
  HushRelayerError,
  PROGRAM_ID,
  createHushClient,
  deriveHushLinkPda,
  buildClaimConfidentialLinkIx,
  buildCancelConfidentialLinkIx,
  TOKEN_2022_PROGRAM_ID,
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

test("createBatch packs multi-tx batches, supports idempotent resume, and recallBatch sweeps active links", async () => {
  const { MessageV1 } = await import("@solana/web3.js");
  const { serializeV1Message, deriveBatchItemSecrets } = await import("./hush-links");

  const makerKeypair = Keypair.generate();
  const blockhash = "11111111111111111111111111111111";

  // Verify deterministic batch item derivation
  const d0a = await deriveBatchItemSecrets({
    maker: makerKeypair.publicKey,
    batchId: "sprint-42",
    index: 0,
  });
  const d0b = await deriveBatchItemSecrets({
    maker: makerKeypair.publicKey,
    batchId: "sprint-42",
    index: 0,
  });
  const d1 = await deriveBatchItemSecrets({
    maker: makerKeypair.publicKey,
    batchId: "sprint-42",
    index: 1,
  });
  assert.equal(d0a.linkPda.toBase58(), d0b.linkPda.toBase58());
  assert.notEqual(d0a.linkPda.toBase58(), d1.linkPda.toBase58());

  // Mock RPC state storing created PDAs on-chain
  const onChainAccounts = new Map<string, ReturnType<typeof makeMockSolLinkAccount>>();
  const sentTxs: Uint8Array[] = [];

  const connection = new Connection("http://127.0.0.1:8899", "confirmed");
  connection.getLatestBlockhash = async () => ({
    blockhash,
    lastValidBlockHeight: 500,
  });
  connection.getMultipleAccountsInfo = async (pubkeys) =>
    pubkeys.map((pk) => onChainAccounts.get(pk.toBase58()) || null);
  connection.sendRawTransaction = async (raw) => {
    const bytes = new Uint8Array(raw);
    sentTxs.push(bytes);
    return bs58.encode(bytes.subarray(1, 65));
  };
  connection.confirmTransaction = (async () => ({
    context: { slot: 1 },
    value: { err: null },
  })) as unknown as Connection["confirmTransaction"];

  // Pre-seed index 0 as already created on-chain to verify idempotent resume
  const [, bump0] = deriveHushLinkPda(d0a.claimKeypair.publicKey);
  onChainAccounts.set(
    d0a.linkPda.toBase58(),
    makeMockSolLinkAccount(makerKeypair.publicKey, d0a.claimKeypair.publicKey, bump0)
  );

  const client = createHushClient({
    connection,
    signer: {
      publicKey: makerKeypair.publicKey,
      async signTransaction(tx) {
        tx.sign(makerKeypair);
        return tx;
      },
    },
  });

  // Create 18 SOL items: index 0 already exists, 17 remaining split across >1 legacy tx
  const items = Array.from({ length: 18 }, () => ({ amount: "0.01" }));
  const batchRes = await client.createBatch({
    batchId: "sprint-42",
    items,
    defaultAsset: "SOL",
  });

  assert.equal(batchRes.batchId, "sprint-42");
  assert.equal(batchRes.failedChunks.length, 0);
  assert.equal(batchRes.items.length, 18);
  assert.equal(batchRes.items[0].alreadyExisted, true);
  assert.equal(batchRes.items[0].signature, undefined);
  assert.equal(batchRes.items[1].alreadyExisted, false);
  assert.ok(batchRes.items[1].signature);
  assert.ok(batchRes.signatures.length >= 2);

  // Verify v1 message serialization packs >25 SOL instructions in a single message
  // and round-trips through @solana/web3.js MessageV1.deserialize
  const v1RawMessages: Uint8Array[] = [];
  const v1Client = createHushClient({
    connection,
    signer: {
      publicKey: makerKeypair.publicKey,
      async signV1Message(msgBytes: Uint8Array) {
        v1RawMessages.push(msgBytes);
        return new Uint8Array(64).fill(7);
      },
    } as import("./hush-links").V1CapableLinkSigner,
  });

  const v1Res = await v1Client.createBatch({
    batchId: "v1-drop-2026",
    items: Array.from({ length: 25 }, () => ({ amount: "0.01" })),
    transactionVersion: "v1",
    v1Config: {
      computeUnitLimit: 1_200_000,
      loadedAccountsDataSizeLimit: 32 * 1024 * 1024,
      priorityFeeLamports: BigInt(5_000),
    },
  });

  assert.equal(v1Res.failedChunks.length, 0);
  assert.equal(v1Res.signatures.length, 1); // All 25 fit in a single 4096-byte v1 tx!
  assert.equal(v1RawMessages.length, 1);
  assert.ok(v1RawMessages[0].length > 1232 && v1RawMessages[0].length <= 4096);

  const parsedV1 = MessageV1.deserialize(v1RawMessages[0]);
  assert.equal(parsedV1.version, 1);
  assert.equal(parsedV1.compiledInstructions.length, 25);
  assert.equal(parsedV1.transactionConfig.priorityFee, 5_000);

  // Verify v1 wire envelope starts with 0x81 and places 64-byte signature at the tail
  const lastRawV1 = sentTxs[sentTxs.length - 1];
  assert.equal(lastRawV1[0], 0x81);
  assert.equal(lastRawV1.length, v1RawMessages[0].length + 64);
  assert.equal(lastRawV1[lastRawV1.length - 1], 7);

  // Verify bulk recall handles mixed batches (active vs already-claimed/missing),
  // ignores out-of-range counts safely, and is idempotent on repeat calls
  const recallRes = await client.recallBatch({
    batchId: "sprint-42",
    count: 4,
  });
  assert.equal(recallRes.failedChunks.length, 0);
  assert.equal(recallRes.items[0].recalled, true);
  assert.equal(recallRes.items[1].recalled, false);
  assert.equal(recallRes.items[2].recalled, false);
  assert.equal(recallRes.items[3].recalled, false);

  // Simulate index 0 PDA closed on-chain after recall, then verify repeat recall is a safe no-op
  onChainAccounts.delete(d0a.linkPda.toBase58());
  const repeatRecall = await client.recallBatch({
    batchId: "sprint-42",
    count: 4,
  });
  assert.equal(repeatRecall.signatures.length, 0);
  assert.equal(repeatRecall.items[0].recalled, false);
});

test("buildClaimConfidentialLinkIx and buildCancelConfidentialLinkIx encode accounts and Borsh payload", () => {
  const feePayer = Keypair.generate().publicKey;
  const caller = Keypair.generate().publicKey;
  const claimAuthority = Keypair.generate().publicKey;
  const maker = Keypair.generate().publicKey;
  const recipient = Keypair.generate().publicKey;
  const mint = Keypair.generate().publicKey;
  const proofCtx: [PublicKey, PublicKey, PublicKey] = [
    Keypair.generate().publicKey,
    Keypair.generate().publicKey,
    Keypair.generate().publicKey,
  ];
  const ixPayload = Uint8Array.from([27, 7, 1, 2, 3, 4]);

  assert.throws(
    () =>
      buildClaimConfidentialLinkIx({
        feePayer,
        claimAuthority,
        maker,
        recipient,
        mint,
        confidentialTransferIxData: new Uint8Array(0),
        proofContextAccounts: proofCtx,
      }),
    /must not be empty/
  );

  const claimIx = buildClaimConfidentialLinkIx({
    feePayer,
    claimAuthority,
    maker,
    recipient,
    mint,
    confidentialTransferIxData: ixPayload,
    proofContextAccounts: proofCtx,
  });

  assert.equal(claimIx.keys.length, 12);
  assert.equal(claimIx.keys[0].pubkey.toBase58(), feePayer.toBase58());
  assert.equal(claimIx.keys[0].isSigner, true);
  assert.equal(claimIx.keys[1].pubkey.toBase58(), claimAuthority.toBase58());
  assert.equal(claimIx.keys[1].isSigner, true);
  assert.equal(claimIx.keys[8].pubkey.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58());
  assert.deepEqual(
    claimIx.keys.slice(9).map((k) => k.pubkey.toBase58()),
    proofCtx.map((p) => p.toBase58())
  );
  assert.equal(claimIx.data.length, 18);
  assert.equal(claimIx.data.readUInt32LE(8), ixPayload.length);
  assert.deepEqual(Array.from(claimIx.data.subarray(12)), Array.from(ixPayload));

  const cancelIx = buildCancelConfidentialLinkIx({
    caller,
    maker,
    mint,
    claimPubkey: claimAuthority,
    confidentialRecallIxData: ixPayload,
    proofContextAccounts: proofCtx,
  });

  assert.equal(cancelIx.keys.length, 10);
  assert.equal(cancelIx.keys[0].pubkey.toBase58(), caller.toBase58());
  assert.equal(cancelIx.keys[0].isSigner, true);
  assert.equal(cancelIx.keys[6].pubkey.toBase58(), TOKEN_2022_PROGRAM_ID.toBase58());
  assert.deepEqual(
    cancelIx.keys.slice(7).map((k) => k.pubkey.toBase58()),
    proofCtx.map((p) => p.toBase58())
  );
  assert.equal(cancelIx.data.readUInt32LE(8), ixPayload.length);
});
