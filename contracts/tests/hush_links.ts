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
  TOKEN_2022_PROGRAM_ID,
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
      .createSolLink(claimAuthority.publicKey, amount, expiresAt)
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
      .claimSolLink()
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
  it("allows claiming a SOL link without a release PIN", async () => {
    const claimAuthority = Keypair.generate();
    const recipient = Keypair.generate();
    const hushLink = deriveHushLinkPda(
      program.programId,
      claimAuthority.publicKey
    );

    const amount = new anchor.BN(25_000_000); // 0.025 SOL
    const expiresAt = new anchor.BN(Math.floor(Date.now() / 1000) + 3600);

    await program.methods
      .createSolLink(claimAuthority.publicKey, amount, expiresAt)
      .accounts({
        maker: maker.publicKey,
        hushLink,
        systemProgram: SystemProgram.programId,
      })
      .signers([maker])
      .rpc();

    const recipientBefore = await connection.getBalance(recipient.publicKey);

    await program.methods
      .claimSolLink()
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

    const recipientAfter = await connection.getBalance(recipient.publicKey);
    const expectedFee = 75_000; // 0.30% of 0.025 SOL (> 50,000 floor)
    expect(recipientAfter - recipientBefore).to.equal(25_000_000 - expectedFee);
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
      .createSplLink(claimAuthority.publicKey, new anchor.BN(depositAmount), expiresAt)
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
        relayerAta: null,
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
      .createSolLink(claimAuthority.publicKey, amount, expiresAt)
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
      .createSolLink(claimAuthority.publicKey, amount, expiresAt)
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

  it("rejects spoofed relayer_ata when relayer_fee is non-zero", async () => {
    const mint = await createMint(connection, maker, maker.publicKey, null, 6);
    const makerAta = await getOrCreateAssociatedTokenAccount(
      connection, maker, mint, maker.publicKey
    );
    await mintTo(connection, maker, mint, makerAta.address, maker, 10_000_000);

    const claimAuthority = Keypair.generate();
    const recipient = Keypair.generate();
    const attacker = Keypair.generate();
    const hushLink = deriveHushLinkPda(program.programId, claimAuthority.publicKey);
    const vaultAta = getAssociatedTokenAddressSync(mint, hushLink, true);
    const recipientAta = getAssociatedTokenAddressSync(mint, recipient.publicKey, true);
    const treasuryAta = getAssociatedTokenAddressSync(mint, TREASURY_PUBKEY, true);
    const spoofRelayerAta = await getOrCreateAssociatedTokenAccount(
      connection, maker, mint, attacker.publicKey
    );

    const expiresAt = new anchor.BN(Math.floor(Date.now() / 1000) + 3600);
    await program.methods
      .createSplLink(claimAuthority.publicKey, new anchor.BN(2_000_000), expiresAt)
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

    let rejected = false;
    try {
      await program.methods
        .claimSplLink(new anchor.BN(50_000))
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
          relayerAta: spoofRelayerAta.address,
          tokenProgram: TOKEN_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([relayer, claimAuthority])
        .rpc();
    } catch (err: any) {
      rejected = String(err).includes("InvalidRelayerAta");
    }
    expect(rejected).to.be.true;
  });
  it("creates a confidential link PDA, blocks non-confidential SPL handlers, and enforces cancel/claim guards", async () => {
    const confMint = await createMint(
      connection,
      maker,
      maker.publicKey,
      null,
      6,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    const makerConfAta = await getOrCreateAssociatedTokenAccount(
      connection,
      maker,
      confMint,
      maker.publicKey,
      false,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );

    const claimAuthority = Keypair.generate();
    const recipient = Keypair.generate();
    const stranger = Keypair.generate();
    const hushLink = deriveHushLinkPda(program.programId, claimAuthority.publicKey);
    const vaultAta = getAssociatedTokenAddressSync(
      confMint,
      hushLink,
      true,
      TOKEN_2022_PROGRAM_ID
    );
    const recipientAta = await getOrCreateAssociatedTokenAccount(
      connection,
      maker,
      confMint,
      recipient.publicKey,
      false,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    const treasuryAta = getAssociatedTokenAddressSync(
      confMint,
      TREASURY_PUBKEY,
      true,
      TOKEN_2022_PROGRAM_ID
    );

    const expiresAt = new anchor.BN(Math.floor(Date.now() / 1000) + 3600);
    await program.methods
      .createConfidentialLink(claimAuthority.publicKey, new anchor.BN(2_000_000), expiresAt)
      .accounts({
        maker: maker.publicKey,
        mint: confMint,
        makerAta: makerConfAta.address,
        hushLink,
        vaultAta,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([maker])
      .rpc();

    const linkAcct: any = await (program.account as any).hushLink.fetch(hushLink);
    expect(linkAcct.isConfidential).to.be.true;
    expect(linkAcct.maker.toBase58()).to.equal(maker.publicKey.toBase58());

    // 1. Legacy claimSplLink must reject confidential links
    let rejectedLegacyClaim = false;
    try {
      await program.methods
        .claimSplLink(null)
        .accounts({
          feePayer: relayer.publicKey,
          claimAuthority: claimAuthority.publicKey,
          maker: maker.publicKey,
          recipient: recipient.publicKey,
          treasury: TREASURY_PUBKEY,
          mint: confMint,
          hushLink,
          vaultAta,
          recipientAta: recipientAta.address,
          treasuryAta,
          relayerAta: null,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([relayer, claimAuthority])
        .rpc();
    } catch (err: any) {
      rejectedLegacyClaim = String(err).includes("InvalidAssetType");
    }
    expect(rejectedLegacyClaim).to.be.true;

    // 2. Stranger cannot cancel before expiry
    let rejectedStrangerCancel = false;
    try {
      await program.methods
        .cancelConfidentialLink(Buffer.from([27, 7]))
        .accounts({
          caller: stranger.publicKey,
          maker: maker.publicKey,
          mint: confMint,
          makerAta: makerConfAta.address,
          hushLink,
          vaultAta,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([stranger])
        .rpc();
    } catch (err: any) {
      rejectedStrangerCancel = String(err).includes("UnauthorizedCancel");
    }
    expect(rejectedStrangerCancel).to.be.true;

    // 3. Empty confidential proof data is rejected
    let rejectedEmptyProof = false;
    try {
      await program.methods
        .claimConfidentialLink(Buffer.alloc(0))
        .accounts({
          feePayer: relayer.publicKey,
          claimAuthority: claimAuthority.publicKey,
          maker: maker.publicKey,
          recipient: recipient.publicKey,
          mint: confMint,
          hushLink,
          vaultAta,
          recipientAta: recipientAta.address,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([relayer, claimAuthority])
        .rpc();
    } catch (err: any) {
      rejectedEmptyProof = String(err).includes("InvalidConfidentialProofAccounts");
    }
    expect(rejectedEmptyProof).to.be.true;
  });

  it("enforces expiry on claim_confidential_link", async () => {
    const confMint = await createMint(
      connection,
      maker,
      maker.publicKey,
      null,
      6,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    const makerConfAta = await getOrCreateAssociatedTokenAccount(
      connection,
      maker,
      confMint,
      maker.publicKey,
      false,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );
    const claimAuthority = Keypair.generate();
    const recipient = Keypair.generate();
    const hushLink = deriveHushLinkPda(program.programId, claimAuthority.publicKey);
    const vaultAta = getAssociatedTokenAddressSync(
      confMint,
      hushLink,
      true,
      TOKEN_2022_PROGRAM_ID
    );
    const recipientAta = await getOrCreateAssociatedTokenAccount(
      connection,
      maker,
      confMint,
      recipient.publicKey,
      false,
      undefined,
      undefined,
      TOKEN_2022_PROGRAM_ID
    );

    const shortExpiry = new anchor.BN(Math.floor(Date.now() / 1000) + 2);
    await program.methods
      .createConfidentialLink(claimAuthority.publicKey, new anchor.BN(2_000_000), shortExpiry)
      .accounts({
        maker: maker.publicKey,
        mint: confMint,
        makerAta: makerConfAta.address,
        hushLink,
        vaultAta,
        tokenProgram: TOKEN_2022_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([maker])
      .rpc();

    await new Promise((r) => setTimeout(r, 3500));

    let rejectedExpired = false;
    try {
      await program.methods
        .claimConfidentialLink(Buffer.from([27, 7]))
        .accounts({
          feePayer: relayer.publicKey,
          claimAuthority: claimAuthority.publicKey,
          maker: maker.publicKey,
          recipient: recipient.publicKey,
          mint: confMint,
          hushLink,
          vaultAta,
          recipientAta: recipientAta.address,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        })
        .signers([relayer, claimAuthority])
        .rpc();
    } catch (err: any) {
      rejectedExpired = String(err).includes("LinkExpired");
    }
    expect(rejectedExpired).to.be.true;
  });
});
