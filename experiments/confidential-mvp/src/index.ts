import { readFileSync } from "node:fs";
try {
  for (const line of readFileSync(new URL("../.env", import.meta.url), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}
import { homedir } from "node:os";
import { join } from "node:path";
import { createClient, generateKeyPairSigner, some, none, type KeyPairSigner } from "@solana/kit";
import { solanaRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  TOKEN_2022_PROGRAM_ADDRESS, extension, fetchToken, findAssociatedTokenPda,
  getConfidentialDepositInstruction, getInitializeConfidentialTransferMintInstruction,
  getInitializeMintInstruction, getMintSize, getMintToInstruction,
} from "@solana-program/token-2022";
import {
  decryptConfidentialTransferBalance, deriveConfidentialKeys,
  getApplyConfidentialPendingBalanceInstructionFromToken, getConfidentialTransferInstructionPlan,
  getConfidentialWithdrawInstructionPlan, getCreateConfidentialTransferAccountInstructionPlan,
} from "@solana-program/token-2022/confidential";
import { AeKey, ElGamalKeypair, ElGamalSecretKey } from "@solana/zk-sdk";

const RPC_URL = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
const KEYPAIR_PATH = (process.env.MAKER_KEYPAIR_PATH ?? "~/.config/solana/devnet-deployer.json").replace(/^~(?=\/|$)/, homedir());
const pause = (ms = 1_500) => new Promise((r) => setTimeout(r, ms));

async function deriveKeys(owner: KeyPairSigner) {
  const { aeKey, elgamalKeypair } = await deriveConfidentialKeys({ signer: owner });
  const elgamalSecretKey = ElGamalSecretKey.fromBytes(elgamalKeypair.secretKey);
  return {
    elgamalPubkey: elgamalKeypair.elgamalPubkey,
    elgamalKeypair: ElGamalKeypair.fromSecretKey(elgamalSecretKey),
    elgamalSecretKey,
    aesKey: AeKey.fromBytes(aeKey),
  };
}
type Keys = Awaited<ReturnType<typeof deriveKeys>>;

async function logBal(label: string, rpc: any, ata: any, keys: Keys) {
  const acct = await fetchToken(rpc, ata);
  const c = decryptConfidentialTransferBalance({
    tokenAccount: acct.data,
    elgamalSecretKey: keys.elgamalSecretKey,
    aesKey: keys.aesKey,
  });
  console.log(`  [${label}] public=${acct.data.amount} | conf_avail=${c.availableBalance} | conf_pend=${c.pendingBalance}`);
  return acct;
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; i < 4; i++) {
    try { return await fn(); } catch (e: any) {
      if (i === 3 || !String(e?.message + e?.cause?.message + e?.context?.causeMessages).includes("429")) throw e;
      await pause(11_000);
    }
  }
  throw new Error("unreachable");
}
async function main() {
  const client = await createClient().use(signerFromFile(KEYPAIR_PATH)).use(solanaRpc({ rpcUrl: RPC_URL }));
  const payer = client.payer;
  const decimals = 2;
  const [escrowA, escrowB, recipient, auditor] = await Promise.all([
    generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner(),
  ]);
  const audKeys = await deriveConfidentialKeys({ signer: auditor });
  const mint = await generateKeyPairSigner();
  const ext = [extension("ConfidentialTransferMint", {
    authority: some(payer.address), autoApproveNewAccounts: true,
    auditorElgamalPubkey: some(audKeys.elgamalKeypair.elgamalPubkey),
  })];
  const space = BigInt(getMintSize(ext));
  const rent = await client.rpc.getMinimumBalanceForRentExemption(space).send();
  await run(async () => client.sendTransaction([
    getCreateAccountInstruction({ payer, newAccount: mint, lamports: rent, space, programAddress: TOKEN_2022_PROGRAM_ADDRESS }),
    getInitializeConfidentialTransferMintInstruction({
      mint: mint.address, authority: some(payer.address), autoApproveNewAccounts: true,
      auditorElgamalPubkey: some(audKeys.elgamalKeypair.elgamalPubkey),
    }),
    getInitializeMintInstruction({ mint: mint.address, decimals, mintAuthority: payer.address, freezeAuthority: none() }),
  ]));
  console.log("[0] RPC:", new URL(RPC_URL).host, "\n[1] Mint:", mint.address);
  await pause();

  const [mKeys, eAKeys, eBKeys, rKeys] = await Promise.all([
    deriveKeys(payer), deriveKeys(escrowA), deriveKeys(escrowB), deriveKeys(recipient),
  ]);
  const ataOf = async (o: KeyPairSigner) => (await findAssociatedTokenPda({
    mint: mint.address, owner: o.address, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
  }))[0];
  const [mAta, eAAta, eBAta, rAta] = await Promise.all([ataOf(payer), ataOf(escrowA), ataOf(escrowB), ataOf(recipient)]);

  for (const [name, owner, keys] of [["Maker", payer, mKeys], ["EscrowA", escrowA, eAKeys], ["EscrowB", escrowB, eBKeys], ["Recipient", recipient, rKeys]] as const) {
    await run(async () => client.sendTransactions(await getCreateConfidentialTransferAccountInstructionPlan({
      rpc: client.rpc, payer, owner, mint: mint.address, elgamalKeypair: keys.elgamalKeypair, aesKey: keys.aesKey,
    })));
    console.log("[2] Configured ATA:", name);
    await pause();
  }

  await run(async () => client.sendTransaction([
    getMintToInstruction({ mint: mint.address, token: mAta, mintAuthority: payer, amount: 5_000n }),
    getConfidentialDepositInstruction({ token: mAta, mint: mint.address, amount: 5_000n, decimals, authority: payer }),
  ]));
  await pause();
  await run(async () => client.sendTransaction([getApplyConfidentialPendingBalanceInstructionFromToken({
    token: mAta, tokenAccount: (await fetchToken(client.rpc, mAta)).data, authority: payer,
    elgamalSecretKey: mKeys.elgamalSecretKey, aesKey: mKeys.aesKey,
  })]));
  console.log("[3] Deposited 5000 (public deposit -> confidential available):");
  await logBal("Maker", client.rpc, mAta, mKeys);
  await pause();

  // Fund EscrowA (1500) -> Gasless Claim to 0-SOL Recipient -> Partial Withdraw (500)
  await run(async () => client.sendTransactions(await getConfidentialTransferInstructionPlan({
    rpc: client.rpc, payer, authority: payer, mint: mint.address,
    sourceToken: mAta, sourceTokenAccount: (await fetchToken(client.rpc, mAta)).data,
    destinationToken: eAAta, destinationTokenAccount: (await fetchToken(client.rpc, eAAta)).data,
    amount: 1_500n, sourceElgamalKeypair: mKeys.elgamalKeypair, aesKey: mKeys.aesKey,
  })));
  await pause();
  await run(async () => client.sendTransaction([getApplyConfidentialPendingBalanceInstructionFromToken({
    token: eAAta, tokenAccount: (await fetchToken(client.rpc, eAAta)).data, authority: escrowA,
    elgamalSecretKey: eAKeys.elgamalSecretKey, aesKey: eAKeys.aesKey,
  })]));
  console.log("[4] Funded EscrowA with 1500 (encrypted on-chain):");
  await logBal("EscrowA", client.rpc, eAAta, eAKeys);
  await pause();

  await run(async () => client.sendTransactions(await getConfidentialTransferInstructionPlan({
    rpc: client.rpc, payer, authority: escrowA, mint: mint.address,
    sourceToken: eAAta, sourceTokenAccount: (await fetchToken(client.rpc, eAAta)).data,
    destinationToken: rAta, destinationTokenAccount: (await fetchToken(client.rpc, rAta)).data,
    amount: 1_500n, sourceElgamalKeypair: eAKeys.elgamalKeypair, aesKey: eAKeys.aesKey,
  })));
  await pause();
  await run(async () => client.sendTransaction([getApplyConfidentialPendingBalanceInstructionFromToken({
    token: rAta, tokenAccount: (await fetchToken(client.rpc, rAta)).data, authority: recipient,
    elgamalSecretKey: rKeys.elgamalSecretKey, aesKey: rKeys.aesKey,
  })]));
  await pause();
  await run(async () => client.sendTransactions(await getConfidentialWithdrawInstructionPlan({
    rpc: client.rpc, payer, authority: recipient, mint: mint.address,
    token: rAta, tokenAccount: (await fetchToken(client.rpc, rAta)).data,
    amount: 500n, decimals, elgamalKeypair: rKeys.elgamalKeypair, aesKey: rKeys.aesKey,
  })));
  console.log("[5] Claimed 1500 & withdrew 500 publicly:");
  await logBal("Recipient", client.rpc, rAta, rKeys);
  await pause();

  // Sender Recall: Fund EscrowB (1000) -> Recall back to Maker (1000)
  await run(async () => client.sendTransactions(await getConfidentialTransferInstructionPlan({
    rpc: client.rpc, payer, authority: payer, mint: mint.address,
    sourceToken: mAta, sourceTokenAccount: (await fetchToken(client.rpc, mAta)).data,
    destinationToken: eBAta, destinationTokenAccount: (await fetchToken(client.rpc, eBAta)).data,
    amount: 1_000n, sourceElgamalKeypair: mKeys.elgamalKeypair, aesKey: mKeys.aesKey,
  })));
  await pause();
  await run(async () => client.sendTransaction([getApplyConfidentialPendingBalanceInstructionFromToken({
    token: eBAta, tokenAccount: (await fetchToken(client.rpc, eBAta)).data, authority: escrowB,
    elgamalSecretKey: eBKeys.elgamalSecretKey, aesKey: eBKeys.aesKey,
  })]));
  console.log("[6] Funded EscrowB with 1000 (unclaimed link):");
  await logBal("EscrowB", client.rpc, eBAta, eBKeys);
  await pause();

  await run(async () => client.sendTransactions(await getConfidentialTransferInstructionPlan({
    rpc: client.rpc, payer, authority: escrowB, mint: mint.address,
    sourceToken: eBAta, sourceTokenAccount: (await fetchToken(client.rpc, eBAta)).data,
    destinationToken: mAta, destinationTokenAccount: (await fetchToken(client.rpc, mAta)).data,
    amount: 1_000n, sourceElgamalKeypair: eBKeys.elgamalKeypair, aesKey: eBKeys.aesKey,
  })));
  await pause();
  await run(async () => client.sendTransaction([getApplyConfidentialPendingBalanceInstructionFromToken({
    token: mAta, tokenAccount: (await fetchToken(client.rpc, mAta)).data, authority: payer,
    elgamalSecretKey: mKeys.elgamalSecretKey, aesKey: mKeys.aesKey,
  })]));
  console.log("[7] Recalled 1000 from EscrowB back to Maker:");
  await logBal("EscrowB", client.rpc, eBAta, eBKeys);
  await logBal("Maker", client.rpc, mAta, mKeys);
}
main().catch((e) => { console.error(e); process.exit(1); });
