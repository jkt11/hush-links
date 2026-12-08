import { homedir } from "node:os";
import { join } from "node:path";
import {
  createClient,
  generateKeyPairSigner,
  some,
  none,
  type KeyPairSigner,
} from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  extension,
  fetchToken,
  findAssociatedTokenPda,
  getConfidentialDepositInstruction,
  getInitializeConfidentialTransferMintInstruction,
  getInitializeMintInstruction,
  getMintSize,
  getMintToInstruction,
} from "@solana-program/token-2022";
import {
  deriveConfidentialKeys,
  getApplyConfidentialPendingBalanceInstructionFromToken,
  getConfidentialTransferInstructionPlan,
  getConfidentialWithdrawInstructionPlan,
  getCreateConfidentialTransferAccountInstructionPlan,
} from "@solana-program/token-2022/confidential";
import { AeKey, ElGamalKeypair, ElGamalSecretKey } from "@solana/zk-sdk";

const RPC_URL = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
const KEYPAIR_PATH =
  process.env.MAKER_KEYPAIR_PATH ??
  join(homedir(), ".config", "solana", "devnet-deployer.json");

async function buildClient() {
  return await createClient()
    .use(signerFromFile(KEYPAIR_PATH))
    .use(solanaRpc({ rpcUrl: RPC_URL }));
}

async function deriveWasmKeys(owner: KeyPairSigner) {
  const { aeKey, elgamalKeypair } = await deriveConfidentialKeys({
    signer: owner,
  });
  const elgamalSecretKey = ElGamalSecretKey.fromBytes(elgamalKeypair.secretKey);
  return {
    elgamalPubkey: elgamalKeypair.elgamalPubkey,
    elgamalKeypair: ElGamalKeypair.fromSecretKey(elgamalSecretKey),
    elgamalSecretKey,
    aesKey: AeKey.fromBytes(aeKey),
  };
}

async function pauseForRpc(ms = 1_500) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const client = await buildClient();
  const payer = client.payer;
  const decimals = 2;

  const escrowAuthority = await generateKeyPairSigner();
  const recipient = await generateKeyPairSigner();
  const auditor = await generateKeyPairSigner();

  console.log("=== HushSend Token-2022 Confidential Balances MVP ===");
  console.log("RPC:", RPC_URL);
  console.log("Maker / Relayer Payer:", payer.address);
  console.log("Ephemeral Escrow Authority:", escrowAuthority.address);
  console.log("0-SOL Recipient:", recipient.address);

  // 1. Initialize confidential mint with optional auditor ElGamal public key
  const auditorKeys = await deriveConfidentialKeys({ signer: auditor });
  const mint = await generateKeyPairSigner();
  const extensions = [
    extension("ConfidentialTransferMint", {
      authority: some(payer.address),
      autoApproveNewAccounts: true,
      auditorElgamalPubkey: some(auditorKeys.elgamalKeypair.elgamalPubkey),
    }),
  ];
  const mintSpace = BigInt(getMintSize(extensions));
  const mintRent = await client.rpc
    .getMinimumBalanceForRentExemption(mintSpace)
    .send();

  await client.sendTransaction([
    getCreateAccountInstruction({
      payer,
      newAccount: mint,
      lamports: mintRent,
      space: mintSpace,
      programAddress: TOKEN_2022_PROGRAM_ADDRESS,
    }),
    getInitializeConfidentialTransferMintInstruction({
      mint: mint.address,
      authority: some(payer.address),
      autoApproveNewAccounts: true,
      auditorElgamalPubkey: some(auditorKeys.elgamalKeypair.elgamalPubkey),
    }),
    getInitializeMintInstruction({
      mint: mint.address,
      decimals,
      mintAuthority: payer.address,
      freezeAuthority: none(),
    }),
  ]);
  console.log("\n[1] Created Confidential Mint:", mint.address);
  await pauseForRpc();

  // 2. Configure confidential ATAs for Maker, Escrow Authority, and 0-SOL Recipient
  const makerKeys = await deriveWasmKeys(payer);
  const escrowKeys = await deriveWasmKeys(escrowAuthority);
  const recipientKeys = await deriveWasmKeys(recipient);

  const [makerAta] = await findAssociatedTokenPda({
    mint: mint.address,
    owner: payer.address,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
  });
  const [escrowAta] = await findAssociatedTokenPda({
    mint: mint.address,
    owner: escrowAuthority.address,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
  });
  const [recipientAta] = await findAssociatedTokenPda({
    mint: mint.address,
    owner: recipient.address,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
  });

  for (const [label, owner, keys] of [
    ["Maker", payer, makerKeys],
    ["Escrow", escrowAuthority, escrowKeys],
    ["Recipient (0 SOL, sponsored)", recipient, recipientKeys],
  ] as const) {
    const plan = await getCreateConfidentialTransferAccountInstructionPlan({
      rpc: client.rpc,
      payer,
      owner,
      mint: mint.address,
      elgamalKeypair: keys.elgamalKeypair,
      aesKey: keys.aesKey,
    });
    await client.sendTransactions(plan);
    console.log(`[2] Configured Confidential ATA for ${label}`);
    await pauseForRpc();
  }

  // 3. Mint & deposit 50.00 tokens (5000 raw units) into Maker's confidential balance
  const initialFund = 5_000n;
  await client.sendTransaction([
    getMintToInstruction({
      mint: mint.address,
      token: makerAta,
      mintAuthority: payer,
      amount: initialFund,
    }),
    getConfidentialDepositInstruction({
      token: makerAta,
      mint: mint.address,
      amount: initialFund,
      decimals,
      authority: payer,
    }),
  ]);
  await pauseForRpc();

  const makerTokenPending = await fetchToken(client.rpc, makerAta);
  await client.sendTransaction([
    getApplyConfidentialPendingBalanceInstructionFromToken({
      token: makerAta,
      tokenAccount: makerTokenPending.data,
      authority: payer,
      elgamalSecretKey: makerKeys.elgamalSecretKey,
      aesKey: makerKeys.aesKey,
    }),
  ]);
  console.log("[3] Funded Maker confidential available balance: 50.00");
  await pauseForRpc();

  // 4. Confidentially fund Escrow ATA with 15.00 tokens (1500 raw units)
  const linkAmount = 1_500n;
  const makerTokenAvail = await fetchToken(client.rpc, makerAta);
  const escrowTokenBefore = await fetchToken(client.rpc, escrowAta);

  const fundEscrowPlan = await getConfidentialTransferInstructionPlan({
    rpc: client.rpc,
    payer,
    authority: payer,
    mint: mint.address,
    sourceToken: makerAta,
    sourceTokenAccount: makerTokenAvail.data,
    destinationToken: escrowAta,
    destinationTokenAccount: escrowTokenBefore.data,
    amount: linkAmount,
    sourceElgamalKeypair: makerKeys.elgamalKeypair,
    aesKey: makerKeys.aesKey,
  });
  await client.sendTransactions(fundEscrowPlan);
  console.log("[4] Confidentially funded Escrow ATA (amount encrypted on-chain)");
  await pauseForRpc();

  const escrowTokenPending = await fetchToken(client.rpc, escrowAta);
  await client.sendTransaction([
    getApplyConfidentialPendingBalanceInstructionFromToken({
      token: escrowAta,
      tokenAccount: escrowTokenPending.data,
      authority: escrowAuthority,
      elgamalSecretKey: escrowKeys.elgamalSecretKey,
      aesKey: escrowKeys.aesKey,
    }),
  ]);
  await pauseForRpc();

  // 5. Gasless Confidential Claim: Escrow ATA -> 0-SOL Recipient ATA
  const escrowTokenAvail = await fetchToken(client.rpc, escrowAta);
  const recipientTokenBefore = await fetchToken(client.rpc, recipientAta);

  const claimPlan = await getConfidentialTransferInstructionPlan({
    rpc: client.rpc,
    payer,
    authority: escrowAuthority,
    mint: mint.address,
    sourceToken: escrowAta,
    sourceTokenAccount: escrowTokenAvail.data,
    destinationToken: recipientAta,
    destinationTokenAccount: recipientTokenBefore.data,
    amount: linkAmount,
    sourceElgamalKeypair: escrowKeys.elgamalKeypair,
    aesKey: escrowKeys.aesKey,
  });
  await client.sendTransactions(claimPlan);
  console.log("[5] Executed gasless confidential claim to 0-SOL Recipient");
  await pauseForRpc();

  // 6. Recipient applies pending balance & executes optional public Withdraw of 5.00 tokens
  const recipientTokenPending = await fetchToken(client.rpc, recipientAta);
  await client.sendTransaction([
    getApplyConfidentialPendingBalanceInstructionFromToken({
      token: recipientAta,
      tokenAccount: recipientTokenPending.data,
      authority: recipient,
      elgamalSecretKey: recipientKeys.elgamalSecretKey,
      aesKey: recipientKeys.aesKey,
    }),
  ]);
  await pauseForRpc();

  const recipientTokenAvail = await fetchToken(client.rpc, recipientAta);
  const withdrawPlan = await getConfidentialWithdrawInstructionPlan({
    rpc: client.rpc,
    payer,
    authority: recipient,
    mint: mint.address,
    token: recipientAta,
    tokenAccount: recipientTokenAvail.data,
    amount: 500n,
    decimals,
    elgamalKeypair: recipientKeys.elgamalKeypair,
    aesKey: recipientKeys.aesKey,
  });
  await client.sendTransactions(withdrawPlan);

  const finalRecipient = await fetchToken(client.rpc, recipientAta);
  console.log(
    "[6] Optional public withdrawal complete. Public recipient balance:",
    finalRecipient.data.amount.toString(),
    "(remaining 10.00 stays confidential)"
  );
}

main().catch((err) => {
  console.error("Confidential MVP failed:", err);
  process.exit(1);
});
