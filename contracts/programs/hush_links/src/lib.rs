use anchor_lang::prelude::*;
use anchor_lang::solana_program::hash::hashv;
use anchor_lang::system_program::{self, Transfer};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_interface::{
    close_account, transfer_checked, CloseAccount, Mint, TokenAccount, TokenInterface,
    TransferChecked,
};

declare_id!("TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak");

pub const TREASURY_PUBKEY: Pubkey = pubkey!("7h5NXsyuvGGYA43X64hddfAxhBFCrxmEgjxHGBpDE7hP");
pub const FEE_BPS: u64 = 30; // 0.30%
pub const MIN_SOL_AMOUNT: u64 = 10_000_000; // 0.01 SOL
pub const MIN_SOL_FEE: u64 = 50_000; // 0.00005 SOL
pub const MIN_SPL_AMOUNT: u64 = 1_000_000; // 1.00 USDC (6 decimals)
pub const MIN_SPL_FEE: u64 = 50_000; // 0.05 USDC (6 decimals)

#[program]
pub mod hush_links {
    use super::*;

    pub fn create_sol_link(
        ctx: Context<CreateSolLink>,
        claim_pubkey: Pubkey,
        amount: u64,
        expires_at: i64,
        pin_hash: Option<[u8; 32]>,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(expires_at > now, HushError::InvalidExpiry);
        require!(amount >= MIN_SOL_AMOUNT, HushError::AmountBelowMinimum);

        let link = &mut ctx.accounts.hush_link;
        link.maker = ctx.accounts.maker.key();
        link.claim_pubkey = claim_pubkey;
        link.mint = None;
        link.amount = amount;
        link.expires_at = expires_at;
        link.pin_hash = pin_hash;
        link.bump = ctx.bumps.hush_link;

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.maker.to_account_info(),
                    to: ctx.accounts.hush_link.to_account_info(),
                },
            ),
            amount,
        )?;

        Ok(())
    }

    pub fn claim_sol_link(ctx: Context<ClaimSolLink>, pin: Option<String>) -> Result<()> {
        let link = &ctx.accounts.hush_link;
        let now = Clock::get()?.unix_timestamp;
        require!(now <= link.expires_at, HushError::LinkExpired);
        require!(link.mint.is_none(), HushError::InvalidAssetType);

        verify_pin(&link.claim_pubkey, link.pin_hash, pin)?;

        let fee = calculate_fee(link.amount, MIN_SOL_FEE)?;
        let net_payout = link
            .amount
            .checked_sub(fee)
            .ok_or(HushError::MathOverflow)?;

        let link_info = ctx.accounts.hush_link.to_account_info();
        let treasury_info = ctx.accounts.treasury.to_account_info();
        let recipient_info = ctx.accounts.recipient.to_account_info();

        **link_info.try_borrow_mut_lamports()? = link_info
            .lamports()
            .checked_sub(link.amount)
            .ok_or(HushError::MathOverflow)?;
        **treasury_info.try_borrow_mut_lamports()? = treasury_info
            .lamports()
            .checked_add(fee)
            .ok_or(HushError::MathOverflow)?;
        **recipient_info.try_borrow_mut_lamports()? = recipient_info
            .lamports()
            .checked_add(net_payout)
            .ok_or(HushError::MathOverflow)?;

        Ok(())
    }

    pub fn cancel_sol_link(ctx: Context<CancelSolLink>) -> Result<()> {
        let link = &ctx.accounts.hush_link;
        let now = Clock::get()?.unix_timestamp;
        require!(link.mint.is_none(), HushError::InvalidAssetType);
        require!(
            ctx.accounts.caller.key() == link.maker || now > link.expires_at,
            HushError::UnauthorizedCancel
        );
        Ok(())
    }

    pub fn create_spl_link(
        ctx: Context<CreateSplLink>,
        claim_pubkey: Pubkey,
        amount: u64,
        expires_at: i64,
        pin_hash: Option<[u8; 32]>,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(expires_at > now, HushError::InvalidExpiry);
        require!(amount >= MIN_SPL_AMOUNT, HushError::AmountBelowMinimum);

        let link = &mut ctx.accounts.hush_link;
        link.maker = ctx.accounts.maker.key();
        link.claim_pubkey = claim_pubkey;
        link.mint = Some(ctx.accounts.mint.key());
        link.amount = amount;
        link.expires_at = expires_at;
        link.pin_hash = pin_hash;
        link.bump = ctx.bumps.hush_link;

        transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.maker_ata.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault_ata.to_account_info(),
                    authority: ctx.accounts.maker.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;

        Ok(())
    }

    pub fn claim_spl_link(
        ctx: Context<ClaimSplLink>,
        pin: Option<String>,
        relayer_fee: Option<u64>,
    ) -> Result<()> {
        let link = &ctx.accounts.hush_link;
        let now = Clock::get()?.unix_timestamp;
        require!(now <= link.expires_at, HushError::LinkExpired);
        require!(
            link.mint == Some(ctx.accounts.mint.key()),
            HushError::InvalidMint
        );

        verify_pin(&link.claim_pubkey, link.pin_hash, pin)?;

        let requested_relayer_fee = relayer_fee.unwrap_or(0);
        if requested_relayer_fee > 0 {
            require!(
                ctx.accounts.fee_payer.key() != ctx.accounts.recipient.key(),
                HushError::InvalidRelayerFee
            );
            require!(
                requested_relayer_fee <= MIN_SPL_FEE,
                HushError::RelayerFeeTooHigh
            );
        }

        let protocol_fee = calculate_fee(link.amount, MIN_SPL_FEE)?;
        let total_deduction = protocol_fee
            .checked_add(requested_relayer_fee)
            .ok_or(HushError::MathOverflow)?;
        let net_payout = link
            .amount
            .checked_sub(total_deduction)
            .ok_or(HushError::MathOverflow)?;

        let claim_key = link.claim_pubkey;
        let bump_seed = [link.bump];
        let signer_seeds: &[&[&[u8]]] = &[&[b"hush_link", claim_key.as_ref(), &bump_seed]];

        transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault_ata.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.treasury_ata.to_account_info(),
                    authority: ctx.accounts.hush_link.to_account_info(),
                },
                signer_seeds,
            ),
            protocol_fee,
            ctx.accounts.mint.decimals,
        )?;

        if requested_relayer_fee > 0 {
            let relayer_ata_info = ctx
                .accounts
                .relayer_ata
                .as_ref()
                .ok_or(HushError::MissingRelayerAta)?;
            require!(
                *relayer_ata_info.owner == ctx.accounts.token_program.key(),
                HushError::InvalidRelayerAta
            );

            transfer_checked(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    TransferChecked {
                        from: ctx.accounts.vault_ata.to_account_info(),
                        mint: ctx.accounts.mint.to_account_info(),
                        to: relayer_ata_info.to_account_info(),
                        authority: ctx.accounts.hush_link.to_account_info(),
                    },
                    signer_seeds,
                ),
                requested_relayer_fee,
                ctx.accounts.mint.decimals,
            )?;
        }

        transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault_ata.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.recipient_ata.to_account_info(),
                    authority: ctx.accounts.hush_link.to_account_info(),
                },
                signer_seeds,
            ),
            net_payout,
            ctx.accounts.mint.decimals,
        )?;

        close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            CloseAccount {
                account: ctx.accounts.vault_ata.to_account_info(),
                destination: ctx.accounts.fee_payer.to_account_info(),
                authority: ctx.accounts.hush_link.to_account_info(),
            },
            signer_seeds,
        ))?;

        Ok(())
    }

    pub fn cancel_spl_link(ctx: Context<CancelSplLink>) -> Result<()> {
        let link = &ctx.accounts.hush_link;
        let now = Clock::get()?.unix_timestamp;
        require!(
            link.mint == Some(ctx.accounts.mint.key()),
            HushError::InvalidMint
        );
        require!(
            ctx.accounts.caller.key() == link.maker || now > link.expires_at,
            HushError::UnauthorizedCancel
        );

        let claim_key = link.claim_pubkey;
        let bump_seed = [link.bump];
        let signer_seeds: &[&[&[u8]]] = &[&[b"hush_link", claim_key.as_ref(), &bump_seed]];

        transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                TransferChecked {
                    from: ctx.accounts.vault_ata.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.maker_ata.to_account_info(),
                    authority: ctx.accounts.hush_link.to_account_info(),
                },
                signer_seeds,
            ),
            link.amount,
            ctx.accounts.mint.decimals,
        )?;

        close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            CloseAccount {
                account: ctx.accounts.vault_ata.to_account_info(),
                destination: ctx.accounts.maker.to_account_info(),
                authority: ctx.accounts.hush_link.to_account_info(),
            },
            signer_seeds,
        ))?;

        Ok(())
    }
}

fn verify_pin(
    claim_pubkey: &Pubkey,
    expected_hash: Option<[u8; 32]>,
    provided_pin: Option<String>,
) -> Result<()> {
    if let Some(expected) = expected_hash {
        let pin_str = provided_pin.ok_or(HushError::PinRequired)?;
        let computed = hashv(&[claim_pubkey.as_ref(), pin_str.as_bytes()]).to_bytes();
        require!(computed == expected, HushError::InvalidPin);
    }
    Ok(())
}

fn calculate_fee(amount: u64, min_fee: u64) -> Result<u64> {
    let bps_fee = amount
        .checked_mul(FEE_BPS)
        .ok_or(HushError::MathOverflow)?
        .checked_div(10_000)
        .ok_or(HushError::MathOverflow)?;
    Ok(bps_fee.max(min_fee))
}

#[account]
#[derive(InitSpace)]
pub struct HushLink {
    pub maker: Pubkey,
    pub claim_pubkey: Pubkey,
    pub mint: Option<Pubkey>,
    pub amount: u64,
    pub expires_at: i64,
    pub pin_hash: Option<[u8; 32]>,
    pub bump: u8,
}

#[derive(Accounts)]
#[instruction(claim_pubkey: Pubkey)]
pub struct CreateSolLink<'info> {
    #[account(mut)]
    pub maker: Signer<'info>,
    #[account(
        init,
        payer = maker,
        space = 8 + HushLink::INIT_SPACE,
        seeds = [b"hush_link", claim_pubkey.as_ref()],
        bump
    )]
    pub hush_link: Account<'info, HushLink>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimSolLink<'info> {
    #[account(mut)]
    pub fee_payer: Signer<'info>,
    pub claim_authority: Signer<'info>,
    #[account(mut)]
    /// CHECK: Verified via has_one = maker on hush_link
    pub maker: UncheckedAccount<'info>,
    #[account(mut)]
    /// CHECK: Arbitrary recipient address (fresh wallet, CEX, or off-ramp)
    pub recipient: UncheckedAccount<'info>,
    #[account(mut, address = TREASURY_PUBKEY)]
    /// CHECK: Constrained to protocol treasury pubkey
    pub treasury: UncheckedAccount<'info>,
    #[account(
        mut,
        close = maker,
        has_one = maker,
        seeds = [b"hush_link", claim_authority.key().as_ref()],
        bump = hush_link.bump
    )]
    pub hush_link: Account<'info, HushLink>,
}

#[derive(Accounts)]
pub struct CancelSolLink<'info> {
    pub caller: Signer<'info>,
    #[account(mut)]
    /// CHECK: Verified via has_one = maker
    pub maker: UncheckedAccount<'info>,
    #[account(
        mut,
        close = maker,
        has_one = maker,
        seeds = [b"hush_link", hush_link.claim_pubkey.as_ref()],
        bump = hush_link.bump
    )]
    pub hush_link: Account<'info, HushLink>,
}

#[derive(Accounts)]
#[instruction(claim_pubkey: Pubkey)]
pub struct CreateSplLink<'info> {
    #[account(mut)]
    pub maker: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = maker,
        associated_token::token_program = token_program
    )]
    pub maker_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(
        init,
        payer = maker,
        space = 8 + HushLink::INIT_SPACE,
        seeds = [b"hush_link", claim_pubkey.as_ref()],
        bump
    )]
    pub hush_link: Account<'info, HushLink>,
    #[account(
        init,
        payer = maker,
        associated_token::mint = mint,
        associated_token::authority = hush_link,
        associated_token::token_program = token_program
    )]
    pub vault_ata: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimSplLink<'info> {
    #[account(mut)]
    pub fee_payer: Signer<'info>,
    pub claim_authority: Signer<'info>,
    #[account(mut)]
    /// CHECK: Verified via has_one = maker
    pub maker: UncheckedAccount<'info>,
    /// CHECK: Arbitrary recipient address
    pub recipient: UncheckedAccount<'info>,
    #[account(address = TREASURY_PUBKEY)]
    /// CHECK: Constrained to protocol treasury pubkey
    pub treasury: UncheckedAccount<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        mut,
        close = maker,
        has_one = maker,
        seeds = [b"hush_link", claim_authority.key().as_ref()],
        bump = hush_link.bump
    )]
    pub hush_link: Account<'info, HushLink>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = hush_link,
        associated_token::token_program = token_program
    )]
    pub vault_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = fee_payer,
        associated_token::mint = mint,
        associated_token::authority = recipient,
        associated_token::token_program = token_program
    )]
    pub recipient_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = fee_payer,
        associated_token::mint = mint,
        associated_token::authority = treasury,
        associated_token::token_program = token_program
    )]
    pub treasury_ata: InterfaceAccount<'info, TokenAccount>,
    /// Optional relayer token account when `relayer_fee` is non-zero
    #[account(mut)]
    /// CHECK: Validated in handler when `relayer_fee > 0`
    pub relayer_ata: Option<UncheckedAccount<'info>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelSplLink<'info> {
    pub caller: Signer<'info>,
    #[account(mut)]
    /// CHECK: Verified via has_one = maker
    pub maker: UncheckedAccount<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = maker,
        associated_token::token_program = token_program
    )]
    pub maker_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(
        mut,
        close = maker,
        has_one = maker,
        seeds = [b"hush_link", hush_link.claim_pubkey.as_ref()],
        bump = hush_link.bump
    )]
    pub hush_link: Account<'info, HushLink>,
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = hush_link,
        associated_token::token_program = token_program
    )]
    pub vault_ata: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[error_code]
pub enum HushError {
    #[msg("Expiration timestamp must be in the future")]
    InvalidExpiry,
    #[msg("Deposit amount is below the minimum viable link floor")]
    AmountBelowMinimum,
    #[msg("This Hush Link has expired and can only be refunded to the sender")]
    LinkExpired,
    #[msg("PIN is required to claim this Hush Link")]
    PinRequired,
    #[msg("Invalid release PIN")]
    InvalidPin,
    #[msg("Only the link creator can cancel before expiration")]
    UnauthorizedCancel,
    #[msg("Invalid asset type for this instruction")]
    InvalidAssetType,
    #[msg("Mint does not match the escrowed token")]
    InvalidMint,
    #[msg("Relayer fee cannot be claimed when fee_payer equals recipient")]
    InvalidRelayerFee,
    #[msg("Requested relayer fee exceeds maximum allowed cap")]
    RelayerFeeTooHigh,
    #[msg("Relayer token account is required for non-zero relayer fee")]
    MissingRelayerAta,
    #[msg("Relayer token account owner is invalid")]
    InvalidRelayerAta,
    #[msg("Arithmetic overflow or underflow")]
    MathOverflow,
}
