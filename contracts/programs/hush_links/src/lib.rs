use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, Transfer};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_interface::{
    close_account, transfer_checked, CloseAccount, Mint, TokenAccount, TokenInterface,
    TransferChecked,
};

declare_id!("TwFGREWSoDPPmaJDJN1b3Dza5UJ1haqv7ZDx7jhPDak");

pub const TREASURY_PUBKEY: Pubkey = pubkey!("7h5NXsyuvGGYA43X64hddfAxhBFCrxmEgjxHGBpDE7hP");
pub const FEE_BPS: u64 = 0; // 0%
pub const MIN_SOL_AMOUNT: u64 = 10_000_000; // 0.01 SOL
pub const MIN_SOL_FEE: u64 = 0; // 0%
pub const MIN_SPL_AMOUNT: u64 = 1_000_000; // 1.00 USDC (6 decimals)
pub const MIN_SPL_FEE: u64 = 0; // 0%

#[program]
pub mod hush_links {
    use super::*;

    pub fn create_sol_link(
        ctx: Context<CreateSolLink>,
        claim_pubkey: Pubkey,
        amount: u64,
        expires_at: i64,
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

    pub fn claim_sol_link(ctx: Context<ClaimSolLink>) -> Result<()> {
        let link = &ctx.accounts.hush_link;
        let now = Clock::get()?.unix_timestamp;
        require!(now <= link.expires_at, HushError::LinkExpired);
        require!(link.mint.is_none(), HushError::InvalidAssetType);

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

        let ata_rent = Rent::get()?.minimum_balance(<anchor_spl::token_2022::spl_token_2022::state::Account as anchor_spl::token_2022::spl_token_2022::solana_program::program_pack::Pack>::LEN);
        if ata_rent > 0 {
            system_program::transfer(
                CpiContext::new(
                    ctx.accounts.system_program.to_account_info(),
                    Transfer {
                        from: ctx.accounts.maker.to_account_info(),
                        to: ctx.accounts.hush_link.to_account_info(),
                    },
                ),
                ata_rent,
            )?;
        }

        Ok(())
    }

    pub fn claim_spl_link(
        ctx: Context<ClaimSplLink>,
        relayer_fee: Option<u64>,
    ) -> Result<()> {
        let link = &ctx.accounts.hush_link;
        require!(!link.is_confidential, HushError::InvalidAssetType);
        let now = Clock::get()?.unix_timestamp;
        require!(now <= link.expires_at, HushError::LinkExpired);
        require!(
            link.mint == Some(ctx.accounts.mint.key()),
            HushError::InvalidMint
        );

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

        if protocol_fee > 0 {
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
        }

        if requested_relayer_fee > 0 {
            let relayer_ata_info = ctx
                .accounts
                .relayer_ata
                .as_ref()
                .ok_or(HushError::MissingRelayerAta)?;
            let expected_relayer_ata =
                anchor_spl::associated_token::get_associated_token_address_with_program_id(
                    &ctx.accounts.mint.key(),
                    &ctx.accounts.fee_payer.key(),
                    &ctx.accounts.token_program.key(),
                );
            require!(
                relayer_ata_info.key() == expected_relayer_ata,
                HushError::InvalidRelayerAta
            );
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

        let recipient_ata_rent = ctx.accounts.recipient_ata.to_account_info().lamports();
        if recipient_ata_rent > 0 {
            let rent = Rent::get()?;
            let min_link_rent = rent.minimum_balance(8 + HushLink::INIT_SPACE);
            let link_info = ctx.accounts.hush_link.to_account_info();
            let fee_payer_info = ctx.accounts.fee_payer.to_account_info();
            let available = link_info.lamports().saturating_sub(min_link_rent);
            let reimbursement = available.min(recipient_ata_rent);
            if reimbursement > 0 {
                **link_info.try_borrow_mut_lamports()? = link_info
                    .lamports()
                    .checked_sub(reimbursement)
                    .ok_or(HushError::MathOverflow)?;
                **fee_payer_info.try_borrow_mut_lamports()? = fee_payer_info
                    .lamports()
                    .checked_add(reimbursement)
                    .ok_or(HushError::MathOverflow)?;
            }
        }

        Ok(())
    }

    pub fn cancel_spl_link(ctx: Context<CancelSplLink>) -> Result<()> {
        let link = &ctx.accounts.hush_link;
        require!(!link.is_confidential, HushError::InvalidAssetType);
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

    pub fn create_confidential_link(
        ctx: Context<CreateConfidentialLink>,
        claim_pubkey: Pubkey,
        expires_at: i64,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(expires_at > now, HushError::InvalidExpiry);

        let link = &mut ctx.accounts.hush_link;
        link.maker = ctx.accounts.maker.key();
        link.claim_pubkey = claim_pubkey;
        link.mint = Some(ctx.accounts.mint.key());
        link.amount = 0;
        link.expires_at = expires_at;
        link.bump = ctx.bumps.hush_link;
        link.is_confidential = true;

        let vault_info = ctx.accounts.vault_ata.to_account_info();
        let vault_data = vault_info.try_borrow_data()?;
        require!(!vault_data.is_empty(), HushError::InvalidConfidentialVault);
        Ok(())
    }

    pub fn reallocate_confidential_vault<'info>(
        ctx: Context<'_, '_, '_, 'info, ManageConfidentialVault<'info>>,
    ) -> Result<()> {
        let link = &ctx.accounts.hush_link;
        require!(link.is_confidential, HushError::InvalidAssetType);
        require!(
            link.mint == Some(ctx.accounts.mint.key()),
            HushError::InvalidMint
        );

        let claim_key = link.claim_pubkey;
        let bump_seed = [link.bump];
        let signer_seeds: &[&[&[u8]]] = &[&[b"hush_link", claim_key.as_ref(), &bump_seed]];

        let ix = anchor_spl::token_2022::spl_token_2022::instruction::reallocate(
            &ctx.accounts.token_program.key(),
            &ctx.accounts.vault_ata.key(),
            &ctx.accounts.payer.key(),
            &ctx.accounts.hush_link.key(),
            &[&ctx.accounts.hush_link.key()],
            &[anchor_spl::token_2022::spl_token_2022::extension::ExtensionType::ConfidentialTransferAccount],
        )?;

        anchor_lang::solana_program::program::invoke_signed(
            &ix,
            &[
                ctx.accounts.vault_ata.to_account_info(),
                ctx.accounts.payer.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
                ctx.accounts.hush_link.to_account_info(),
                ctx.accounts.token_program.to_account_info(),
            ],
            signer_seeds,
        )?;

        Ok(())
    }

    pub fn configure_confidential_vault<'info>(
        ctx: Context<'_, '_, '_, 'info, ManageConfidentialVault<'info>>,
        configure_account_ix_data: Vec<u8>,
    ) -> Result<()> {
        let link = &ctx.accounts.hush_link;
        require!(link.is_confidential, HushError::InvalidAssetType);
        require!(
            link.mint == Some(ctx.accounts.mint.key()),
            HushError::InvalidMint
        );
        require!(
            !configure_account_ix_data.is_empty(),
            HushError::InvalidConfidentialProofAccounts
        );

        let claim_key = link.claim_pubkey;
        let bump_seed = [link.bump];
        let signer_seeds: &[&[&[u8]]] = &[&[b"hush_link", claim_key.as_ref(), &bump_seed]];

        let ix_sysvar_id = anchor_lang::solana_program::sysvar::instructions::id();
        let ix_sysvar_info = ctx
            .remaining_accounts
            .iter()
            .find(|a| *a.key == ix_sysvar_id)
            .cloned()
            .ok_or(error!(HushError::InvalidConfidentialProofAccounts))?;

        let mut metas = vec![
            AccountMeta::new(ctx.accounts.vault_ata.key(), false),
            AccountMeta::new_readonly(ctx.accounts.mint.key(), false),
            AccountMeta::new_readonly(ix_sysvar_id, false),
            AccountMeta::new_readonly(ctx.accounts.hush_link.key(), true),
        ];
        let mut infos = vec![
            ctx.accounts.vault_ata.to_account_info(),
            ctx.accounts.mint.to_account_info(),
            ix_sysvar_info,
            ctx.accounts.hush_link.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
        ];

        let excluded = [
            ix_sysvar_id,
            ctx.accounts.hush_link.key(),
            ctx.accounts.vault_ata.key(),
            ctx.accounts.mint.key(),
        ];
        append_validated_remaining_accounts(ctx.remaining_accounts, &excluded, &mut metas, &mut infos)?;

        anchor_lang::solana_program::program::invoke_signed(
            &anchor_lang::solana_program::instruction::Instruction {
                program_id: ctx.accounts.token_program.key(),
                accounts: metas,
                data: configure_account_ix_data,
            },
            &infos,
            signer_seeds,
        )?;

        Ok(())
    }

    pub fn apply_vault_pending_balance<'info>(
        ctx: Context<'_, '_, '_, 'info, ManageConfidentialVault<'info>>,
        apply_pending_ix_data: Vec<u8>,
    ) -> Result<()> {
        let link = &ctx.accounts.hush_link;
        require!(link.is_confidential, HushError::InvalidAssetType);
        require!(
            link.mint == Some(ctx.accounts.mint.key()),
            HushError::InvalidMint
        );
        require!(
            !apply_pending_ix_data.is_empty(),
            HushError::InvalidConfidentialProofAccounts
        );

        let claim_key = link.claim_pubkey;
        let bump_seed = [link.bump];
        let signer_seeds: &[&[&[u8]]] = &[&[b"hush_link", claim_key.as_ref(), &bump_seed]];

        let mut metas = vec![
            AccountMeta::new(ctx.accounts.vault_ata.key(), false),
            AccountMeta::new_readonly(ctx.accounts.hush_link.key(), true),
        ];
        let mut infos = vec![
            ctx.accounts.vault_ata.to_account_info(),
            ctx.accounts.hush_link.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
        ];

        let excluded = [
            ctx.accounts.hush_link.key(),
            ctx.accounts.vault_ata.key(),
            ctx.accounts.mint.key(),
        ];
        append_validated_remaining_accounts(ctx.remaining_accounts, &excluded, &mut metas, &mut infos)?;

        anchor_lang::solana_program::program::invoke_signed(
            &anchor_lang::solana_program::instruction::Instruction {
                program_id: ctx.accounts.token_program.key(),
                accounts: metas,
                data: apply_pending_ix_data,
            },
            &infos,
            signer_seeds,
        )?;

        Ok(())
    }

    pub fn claim_confidential_link<'info>(
        ctx: Context<'_, '_, '_, 'info, ClaimConfidentialLink<'info>>,
        confidential_transfer_ix_data: Vec<u8>,
        close_vault_ata: bool,
    ) -> Result<()> {
        let link = &ctx.accounts.hush_link;
        let now = Clock::get()?.unix_timestamp;
        require!(link.is_confidential, HushError::InvalidAssetType);
        require!(now <= link.expires_at, HushError::LinkExpired);
        require!(
            link.mint == Some(ctx.accounts.mint.key()),
            HushError::InvalidMint
        );
        require!(
            !confidential_transfer_ix_data.is_empty(),
            HushError::InvalidConfidentialProofAccounts
        );

        let claim_key = link.claim_pubkey;
        let bump_seed = [link.bump];
        let signer_seeds: &[&[&[u8]]] = &[&[b"hush_link", claim_key.as_ref(), &bump_seed]];

        let mut metas = vec![
            AccountMeta::new(ctx.accounts.vault_ata.key(), false),
            AccountMeta::new_readonly(ctx.accounts.mint.key(), false),
            AccountMeta::new(ctx.accounts.recipient_ata.key(), false),
        ];
        let mut infos = vec![
            ctx.accounts.vault_ata.to_account_info(),
            ctx.accounts.mint.to_account_info(),
            ctx.accounts.recipient_ata.to_account_info(),
            ctx.accounts.hush_link.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
        ];
        let excluded = [
            ctx.accounts.hush_link.key(),
            ctx.accounts.vault_ata.key(),
            ctx.accounts.mint.key(),
        ];
        append_validated_remaining_accounts(ctx.remaining_accounts, &excluded, &mut metas, &mut infos)?;
        metas.push(AccountMeta::new_readonly(ctx.accounts.hush_link.key(), true));
        anchor_lang::solana_program::program::invoke_signed(
            &anchor_lang::solana_program::instruction::Instruction {
                program_id: ctx.accounts.token_program.key(),
                accounts: metas,
                data: confidential_transfer_ix_data,
            },
            &infos,
            signer_seeds,
        )?;
        if close_vault_ata {
            close_account(CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                CloseAccount {
                    account: ctx.accounts.vault_ata.to_account_info(),
                    destination: ctx.accounts.maker.to_account_info(),
                    authority: ctx.accounts.hush_link.to_account_info(),
                },
                signer_seeds,
            ))?;
        }
        Ok(())
    }

    pub fn cancel_confidential_link<'info>(
        ctx: Context<'_, '_, '_, 'info, CancelConfidentialLink<'info>>,
        confidential_recall_ix_data: Vec<u8>,
        close_vault_ata: bool,
    ) -> Result<()> {
        let link = &ctx.accounts.hush_link;
        let now = Clock::get()?.unix_timestamp;
        require!(link.is_confidential, HushError::InvalidAssetType);
        require!(
            link.mint == Some(ctx.accounts.mint.key()),
            HushError::InvalidMint
        );
        require!(
            ctx.accounts.caller.key() == link.maker || now > link.expires_at,
            HushError::UnauthorizedCancel
        );
        require!(
            !confidential_recall_ix_data.is_empty(),
            HushError::InvalidConfidentialProofAccounts
        );

        let claim_key = link.claim_pubkey;
        let bump_seed = [link.bump];
        let signer_seeds: &[&[&[u8]]] = &[&[b"hush_link", claim_key.as_ref(), &bump_seed]];

        let mut metas = vec![
            AccountMeta::new(ctx.accounts.vault_ata.key(), false),
            AccountMeta::new_readonly(ctx.accounts.mint.key(), false),
            AccountMeta::new(ctx.accounts.maker_ata.to_account_info().key(), false),
        ];
        let mut infos = vec![
            ctx.accounts.vault_ata.to_account_info(),
            ctx.accounts.mint.to_account_info(),
            ctx.accounts.maker_ata.to_account_info(),
            ctx.accounts.hush_link.to_account_info(),
            ctx.accounts.token_program.to_account_info(),
        ];
        let excluded = [
            ctx.accounts.hush_link.key(),
            ctx.accounts.vault_ata.key(),
            ctx.accounts.mint.key(),
        ];
        append_validated_remaining_accounts(ctx.remaining_accounts, &excluded, &mut metas, &mut infos)?;
        metas.push(AccountMeta::new_readonly(ctx.accounts.hush_link.key(), true));
        anchor_lang::solana_program::program::invoke_signed(
            &anchor_lang::solana_program::instruction::Instruction {
                program_id: ctx.accounts.token_program.key(),
                accounts: metas,
                data: confidential_recall_ix_data,
            },
            &infos,
            signer_seeds,
        )?;
        if close_vault_ata {
            close_account(CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                CloseAccount {
                    account: ctx.accounts.vault_ata.to_account_info(),
                    destination: ctx.accounts.maker.to_account_info(),
                    authority: ctx.accounts.hush_link.to_account_info(),
                },
                signer_seeds,
            ))?;
        }
        Ok(())
    }
}

const MAX_CONFIDENTIAL_REMAINING_ACCOUNTS: usize = 8;

fn append_validated_remaining_accounts<'info>(
    remaining_accounts: &[AccountInfo<'info>],
    excluded_keys: &[Pubkey],
    metas: &mut Vec<AccountMeta>,
    infos: &mut Vec<AccountInfo<'info>>,
) -> Result<()> {
    require!(
        remaining_accounts.len() <= MAX_CONFIDENTIAL_REMAINING_ACCOUNTS,
        HushError::InvalidConfidentialProofAccounts
    );
    for acc in remaining_accounts {
        if excluded_keys.iter().any(|k| k == acc.key) {
            continue;
        }
        metas.push(if acc.is_writable {
            AccountMeta::new(*acc.key, false)
        } else {
            AccountMeta::new_readonly(*acc.key, false)
        });
        infos.push(acc.clone());
    }
    Ok(())
}

fn calculate_fee(_amount: u64, _min_fee: u64) -> Result<u64> {
    Ok(0)
}

#[account]
#[derive(InitSpace)]
pub struct HushLink {
    pub maker: Pubkey,
    pub claim_pubkey: Pubkey,
    pub mint: Option<Pubkey>,
    pub amount: u64,
    pub expires_at: i64,
    pub bump: u8,
    pub is_confidential: bool,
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
    /// Checked when `protocol_fee > 0`
    #[account(mut)]
    /// CHECK: Validated in handler when non-zero protocol fee is transferred
    pub treasury_ata: UncheckedAccount<'info>,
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

#[derive(Accounts)]
#[instruction(claim_pubkey: Pubkey)]
pub struct CreateConfidentialLink<'info> {
    #[account(mut)]
    pub maker: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = maker, associated_token::token_program = token_program)]
    pub maker_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(init, payer = maker, space = 8 + HushLink::INIT_SPACE, seeds = [b"hush_link", claim_pubkey.as_ref()], bump)]
    pub hush_link: Account<'info, HushLink>,
    #[account(init, payer = maker, associated_token::mint = mint, associated_token::authority = hush_link, associated_token::token_program = token_program)]
    pub vault_ata: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ManageConfidentialVault<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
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
    #[account(address = anchor_spl::token_2022::ID)]
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimConfidentialLink<'info> {
    #[account(mut)]
    pub fee_payer: Signer<'info>,
    pub claim_authority: Signer<'info>,
    #[account(mut)]
    /// CHECK: Verified via has_one = maker
    pub maker: UncheckedAccount<'info>,
    /// CHECK: Recipient address
    pub recipient: UncheckedAccount<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, close = maker, has_one = maker, seeds = [b"hush_link", claim_authority.key().as_ref()], bump = hush_link.bump)]
    pub hush_link: Account<'info, HushLink>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = hush_link, associated_token::token_program = token_program)]
    pub vault_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = recipient, associated_token::token_program = token_program)]
    pub recipient_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(address = anchor_spl::token_2022::ID)]
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct CancelConfidentialLink<'info> {
    pub caller: Signer<'info>,
    #[account(mut)]
    /// CHECK: Verified via has_one = maker
    pub maker: UncheckedAccount<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = maker, associated_token::token_program = token_program)]
    pub maker_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, close = maker, has_one = maker, seeds = [b"hush_link", hush_link.claim_pubkey.as_ref()], bump = hush_link.bump)]
    pub hush_link: Account<'info, HushLink>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = hush_link, associated_token::token_program = token_program)]
    pub vault_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(address = anchor_spl::token_2022::ID)]
    pub token_program: Interface<'info, TokenInterface>,
}

#[error_code]
pub enum HushError {
    #[msg("Expiration timestamp must be in the future")]
    InvalidExpiry,
    #[msg("Deposit amount is below the minimum viable link floor")]
    AmountBelowMinimum,
    #[msg("This Hush Link has expired and can only be refunded to the sender")]
    LinkExpired,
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
    #[msg("Invalid confidential vault account")]
    InvalidConfidentialVault,
    #[msg("Invalid or missing confidential proof accounts or instruction data")]
    InvalidConfidentialProofAccounts,
    #[msg("Arithmetic overflow")]
    MathOverflow,
}
