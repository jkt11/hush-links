import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createMint,
  getAccount,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";
import { createHash } from "crypto";
import { expect } from "chai";

const TREASURY_PUBKEY = new PublicKey(
  "7h5NXsyuvGGYA43X64hddfAxhBFCrxmEgjxHGBpDE7hP"
);

function deriveHushLinkPda(
  programId: PublicKey,
  claimPubkey: PublicKey
): PublicKey {
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("hush_link"), claimPubkey.toBuffer()],
    programId
  );
  return pda;
}

function computeSaltedPinHash(claimPubkey: PublicKey, pin: string): number[] {
  const digest = createHash("sha256")
    .update(claimPubkey.toBuffer())
    .update(Buffer.from(pin, "utf8"))
    .digest();
  return Array.from(digest);
}

describe("hush_links escrow protocol", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);

  const program = anchor.workspace.HushLinks as Program;
  const connection = provider.connection;

  const maker = Keypair.generate();
  const relayer = Keypair.generate();

  before(async () => {
    for (const kp of [maker, relayer]) {
      const sig = await connection.requestAirdrop(
        kp.publicKey,
        5 * LAMPORTS_PER_SOL
      );
      await connection.confirmTransaction(sig, "confirmed");
    }
  });

  it("creates a SOL Hush Link and settles gaslessly to a 0-SOL recipient", async () => {
    const claimAuthority = Keypair.generate();
    const recipient = Keypair.generate(); // 0 SOL balance
    const hushLink = deriveHushLinkPda(
      program.programId,
      claimAuthority.publicKey
    );

    const amount = new anchor.BN(100_000_000); // 0.1 SOL
    const expiresAt = new anchor.BN(Math.floor(Date.now() / 1000) + 3600);

    await program.methods
      .createSolLink(claimAuthority.publicKey, amount, expiresAt, null)
      .accounts({
        maker: maker.publicKey,
        hushLink,
        systemProgram: SystemProgram.programId,
      })
      .signers([maker])
      .rpc();

    const treasuryBefore = await connection.getBalance(TREASURY_PUBKEY);

    // Relayer sponsors transaction fee; recipient has 0 SOL
    await program.methods
      .claimSolLink(null)
      .accounts({
        feePayer: relayer.publicKey,
        claimAuthority: claimAuthority.publicKey,
        maker: maker.publicKey,
        recipient: recipient.publicKey,
        treasury: TREASURY_PUBKEY,
        hushLink,
      })
      .signers([relayer, claimAuthority])
      .rpc();

    const expectedFee = 300_000; // 0.30% of 0.1 SOL
    const expectedNet = 100_000_000 - expectedFee;

    const recipientAfter = await connection.getBalance(recipient.publicKey);
    const treasuryAfter = await connection.getBalance(TREASURY_PUBKEY);
    const pdaInfo = await connection.getAccountInfo(hushLink);

    expect(recipientAfter).to.equal(expectedNet);
    // Treasury keypair is also Anchor's default localnet validator/provider keypair
    expect(treasuryAfter - treasuryBefore).to.be.at.least(expectedFee - 25_000);
    expect(pdaInfo).to.be.null;
  });

  it("enforces salted 4-digit release PIN on claim", async () => {
    const claimAuthority = Keypair.generate();
    const recipient = Keypair.generate();
    const hushLink = deriveHushLinkPda(
      program.programId,
      claimAuthority.publicKey
    );

    const pin = "4829";
    const pinHash = computeSaltedPinHash(claimAuthority.publicKey, pin);
    const amount = new anchor.BN(20_000_000); // 0.02 SOL
    const expiresAt = new anchor.BN(Math.floor(Date.now() / 1000) + 3600);

    await program.methods
      .createSolLink(claimAuthority.publicKey, amount, expiresAt, pinHash)
      .accounts({
        maker: maker.publicKey,
        hushLink,
        systemProgram: SystemProgram.programId,
      })
      .signers([maker])
      .rpc();

    // Attempt without PIN -> PinRequired
    let missingPinFailed = false;
    try {
      await program.methods
        .claimSolLink(null)
        .accounts({
          feePayer: relayer.publicKey,
          claimAuthority: claimAuthority.publicKey,
          maker: maker.publicKey,
          recipient: recipient.publicKey,
          treasury: TREASURY_PUBKEY,
          hushLink,
        })
        .signers([relayer, claimAuthority])
        .rpc();
    } catch (err: any) {
      missingPinFailed = String(err).includes("PinRequired");
    }
    expect(missingPinFailed).to.be.true;

    // Attempt with wrong PIN -> InvalidPin
    let wrongPinFailed = false;
    try {
      await program.methods
        .claimSolLink("0000")
        .accounts({
          feePayer: relayer.publicKey,
          claimAuthority: claimAuthority.publicKey,
          maker: maker.publicKey,
          recipient: recipient.publicKey,
          treasury: TREASURY_PUBKEY,
          hushLink,
        })
        .signers([relayer, claimAuthority])
        .rpc();
    } catch (err: any) {
      wrongPinFailed = String(err).includes("InvalidPin");
    }
    expect(wrongPinFailed).to.be.true;

    // Attempt with valid PIN -> succeeds
    await program.methods
      .claimSolLink(pin)
      .accounts({
        feePayer: relayer.publicKey,
        claimAuthority: claimAuthority.publicKey,
        maker: maker.publicKey,
        recipient: recipient.publicKey,
        treasury: TREASURY_PUBKEY,
        hushLink,
      })
      .signers([relayer, claimAuthority])
      .rpc();

    const recipientBalance = await connection.getBalance(recipient.publicKey);
    expect(recipientBalance).to.equal(20_000_000 - 60_000);
  });

  it("creates an SPL token link and settles gaslessly with ATA creation", async () => {
    const mint = await createMint(
      connection,
      maker,
      maker.publicKey,
      null,
      6 // 6 decimals like USDC
    );

    const makerAta = await getOrCreateAssociatedTokenAccount(
      connection,
      maker,
      mint,
      maker.publicKey
    );

    const depositAmount = 100_000_000; // 100.000000 USDC
    await mintTo(
      connection,
      maker,
      mint,
      makerAta.address,
      maker,
      depositAmount
    );

    const claimAuthority = Keypair.generate();
    const recipient = Keypair.generate(); // 0 SOL, no ATA yet
    const hushLink = deriveHushLinkPda(
      program.programId,
      claimAuthority.publicKey
    );
    const vaultAta = getAssociatedTokenAddressSync(mint, hushLink, true);
    const recipientAta = getAssociatedTokenAddressSync(
      mint,
      recipient.publicKey,
      true
    );
    const treasuryAta = getAssociatedTokenAddressSync(
      mint,
      TREASURY_PUBKEY,
      true
    );

    const expiresAt = new anchor.BN(Math.floor(Date.now() / 1000) + 3600);

    await program.methods
      .createSplLink(
        claimAuthority.publicKey,
        new anchor.BN(depositAmount),
        expiresAt,
        null
      )
      .accounts({
        maker: maker.publicKey,
        mint,
        makerAta: makerAta.address,
        hushLink,
        vaultAta,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([maker])
      .rpc();

    await program.methods
      .claimSplLink(null)
      .accounts({
        feePayer: relayer.publicKey,
        claimAuthority: claimAuthority.publicKey,
        maker: maker.publicKey,
        recipient: recipient.publicKey,
        treasury: TREASURY_PUBKEY,
        mint,
        hushLink,
        vaultAta,
        recipientAta,
        treasuryAta,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([relayer, claimAuthority])
      .rpc();

    const expectedFee = BigInt(300_000); // 0.30 USDC
    const expectedNet = BigInt(depositAmount) - expectedFee;

    const recipientTokenAcc = await getAccount(connection, recipientAta);
    const treasuryTokenAcc = await getAccount(connection, treasuryAta);
    const vaultInfo = await connection.getAccountInfo(vaultAta);

    expect(recipientTokenAcc.amount).to.equal(expectedNet);
    expect(treasuryTokenAcc.amount).to.equal(expectedFee);
    expect(vaultInfo).to.be.null;
  });

  it("blocks unauthorized cancellation before expiry and allows maker recall", async () => {
    const claimAuthority = Keypair.generate();
    const stranger = Keypair.generate();
    const hushLink = deriveHushLinkPda(
      program.programId,
      claimAuthority.publicKey
    );

    const amount = new anchor.BN(50_000_000); // 0.05 SOL
    const expiresAt = new anchor.BN(Math.floor(Date.now() / 1000) + 3600);

    await program.methods
      .createSolLink(claimAuthority.publicKey, amount, expiresAt, null)
      .accounts({
        maker: maker.publicKey,
        hushLink,
        systemProgram: SystemProgram.programId,
      })
      .signers([maker])
      .rpc();

    // Stranger cannot cancel active link
    let unauthorizedFailed = false;
    try {
      await program.methods
        .cancelSolLink()
        .accounts({
          caller: stranger.publicKey,
          maker: maker.publicKey,
          hushLink,
        })
        .signers([stranger])
        .rpc();
    } catch (err: any) {
      unauthorizedFailed = String(err).includes("UnauthorizedCancel");
    }
    expect(unauthorizedFailed).to.be.true;

    // Maker recalls 100% of principal + PDA rent
    const makerBefore = await connection.getBalance(maker.publicKey);
    await program.methods
      .cancelSolLink()
      .accounts({
        caller: maker.publicKey,
        maker: maker.publicKey,
        hushLink,
      })
      .signers([maker])
      .rpc();

    const makerAfter = await connection.getBalance(maker.publicKey);
    const pdaInfo = await connection.getAccountInfo(hushLink);

    expect(makerAfter).to.be.greaterThan(makerBefore + 50_000_000 - 10_000);
    expect(pdaInfo).to.be.null;
  });

  it("allows permissionless expiry refund back to maker once expired", async () => {
    const claimAuthority = Keypair.generate();
    const cranker = Keypair.generate();
    const sig = await connection.requestAirdrop(
      cranker.publicKey,
      LAMPORTS_PER_SOL
    );
    await connection.confirmTransaction(sig, "confirmed");

    const hushLink = deriveHushLinkPda(
      program.programId,
      claimAuthority.publicKey
    );

    const amount = new anchor.BN(25_000_000); // 0.025 SOL
    const expiresAt = new anchor.BN(Math.floor(Date.now() / 1000) + 2);

    await program.methods
      .createSolLink(claimAuthority.publicKey, amount, expiresAt, null)
      .accounts({
        maker: maker.publicKey,
        hushLink,
        systemProgram: SystemProgram.programId,
      })
      .signers([maker])
      .rpc();

    // Wait until on-chain cluster Clock advances past expiresAt
    while (true) {
      const slot = await connection.getSlot("confirmed");
      const blockTime = await connection.getBlockTime(slot);
      if (blockTime && blockTime > expiresAt.toNumber()) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    const makerBefore = await connection.getBalance(maker.publicKey);
    await program.methods
      .cancelSolLink()
      .accounts({
        caller: cranker.publicKey,
        maker: maker.publicKey,
        hushLink,
      })
      .signers([cranker])
      .rpc();

    const makerAfter = await connection.getBalance(maker.publicKey);
    expect(makerAfter).to.be.greaterThan(makerBefore + 25_000_000);
  });
});
