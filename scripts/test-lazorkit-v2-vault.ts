import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createTransferCheckedInstruction } from "@solana/spl-token";
import { LazorKitClient, PROGRAM_ID_DEVNET, Actions } from "@lazorkit/sdk-legacy";
import { buildCreateSplLinkIx, buildClaimSplLinkIx } from "../packages/sdk/src/index";
import * as crypto from "node:crypto";
import * as fs from "node:fs";

const DEVNET_RPC = process.env.SOLANA_DEVNET_RPC ?? "https://api.devnet.solana.com";
const DEVNET_USDC_MINT = new PublicKey(process.env.DEVNET_USDC_MINT ?? "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");

function loadKeypair(filePath: string): Keypair {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

async function main() {
  const connection = new Connection(DEVNET_RPC, "confirmed");
  const payer = loadKeypair(process.env.PAYER_KEYPAIR_PATH!);
  const progInfo = await connection.getAccountInfo(PROGRAM_ID_DEVNET);
  if (!progInfo?.executable) throw new Error(`V2 program not executable: ${PROGRAM_ID_DEVNET.toBase58()}`);

  const lkClient = new LazorKitClient(connection, PROGRAM_ID_DEVNET);
  const userSeed = new Uint8Array(crypto.randomBytes(32));
  const [walletPda] = lkClient.findWallet(userSeed);
  const [vaultPda] = lkClient.findVault(walletPda);
  const vaultUsdcAta = getAssociatedTokenAddressSync(DEVNET_USDC_MINT, vaultPda, true);

  console.log("PDAs:", { wallet: walletPda.toBase58(), vault: vaultPda.toBase58(), ata: vaultUsdcAta.toBase58() });

  // Test 2: Claim SPL link into uninitialized vaultPda
  const claimKeypair = Keypair.generate();
  const createIx = buildCreateSplLinkIx({
    maker: payer.publicKey,
    claimPubkey: claimKeypair.publicKey,
    amount: BigInt(1_000_000),
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    mint: DEVNET_USDC_MINT,
  });
  await sendAndConfirmTransaction(connection, new Transaction().add(createIx), [payer]);

  const balBefore = await connection.getBalance(payer.publicKey);
  const claimIx = buildClaimSplLinkIx({
    feePayer: payer.publicKey,
    claimAuthority: claimKeypair.publicKey,
    maker: payer.publicKey,
    recipient: vaultPda,
    mint: DEVNET_USDC_MINT,
    relayerFee: BigInt(0),
  });
  const claimSig = await sendAndConfirmTransaction(connection, new Transaction().add(claimIx), [payer, claimKeypair]);
  const balAfter = await connection.getBalance(payer.publicKey);
  const ataBal = await connection.getTokenAccountBalance(vaultUsdcAta);
  console.log("Test 2 OK:", { claimSig, usdc: ataBal.value.uiAmountString, claimTxLamportDelta: balAfter - balBefore });

  // Test 3: Lazy createWallet over pre-funded vaultPda
  const owner = Keypair.generate();
  const { instructions: createWalletIxs } = await lkClient.createWallet({
    payer: payer.publicKey,
    userSeed,
    owner: { type: "ed25519", publicKey: owner.publicKey },
  });
  const initSig = await sendAndConfirmTransaction(connection, new Transaction().add(...createWalletIxs), [payer]);
  console.log("Test 3 OK:", { initSig, walletExists: Boolean(await connection.getAccountInfo(walletPda)) });

  // Test 4: Create bounded session & transfer 0.50 USDC out of vaultPda
  const sessionKeypair = Keypair.generate();
  const { unixTimestamp } = await lkClient.getClusterTime();
  const { instructions: sessionIxs, sessionPda } = await lkClient.createSession({
    payer: payer.publicKey,
    walletPda,
    adminSigner: { type: "ed25519", publicKey: owner.publicKey },
    sessionKey: sessionKeypair.publicKey,
    expiresAt: unixTimestamp + BigInt(3600),
    actions: [Actions.tokenLimit({ mint: DEVNET_USDC_MINT, remaining: BigInt(500_000) })],
  });
  const sessionSig = await sendAndConfirmTransaction(
    connection,
    new Transaction().add(...sessionIxs),
    [payer, owner]
  );

  const payerUsdcAta = getAssociatedTokenAddressSync(DEVNET_USDC_MINT, payer.publicKey);
  const transferIx = createTransferCheckedInstruction(
    vaultUsdcAta,
    DEVNET_USDC_MINT,
    payerUsdcAta,
    vaultPda,
    BigInt(500_000),
    6
  );
  const { instructions: execIxs } = await lkClient.execute({
    payer: payer.publicKey,
    walletPda,
    signer: { type: "session", sessionPda, sessionKeyPubkey: sessionKeypair.publicKey },
    instructions: [transferIx],
  });
  const execSig = await sendAndConfirmTransaction(
    connection,
    new Transaction().add(...execIxs),
    [payer, sessionKeypair]
  );
  const postVaultBal = await connection.getTokenAccountBalance(vaultUsdcAta);
  console.log("Test 4 OK:", { sessionSig, execSig, remainingVaultUsdc: postVaultBal.value.uiAmountString });
}

main().catch((e) => { console.error(e); process.exit(1); });
