import fs from "fs";
import path from "path";
import { DatabaseSync } from "node:sqlite";

export interface RateLimitRule {
  bucketKey: string;
  limit: number;
  windowMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  resetAtMs: number;
}

export type ClaimReservationResult =
  | { status: "reserved" }
  | { status: "already_settled"; signature?: string | null }
  | { status: "in_flight"; expiresAtMs: number };

export interface SpendReservationResult {
  allowed: boolean;
  reservationId?: string;
  reason?: string;
  dailyUsedLamports: bigint;
  dailyCapLamports: bigint;
}

export interface RelayerGuardOptions {
  dbPath: string;
  dailySpendCapLamports: bigint;
  minFloatLamports: bigint;
  reservationTtlMs?: number;
}

export class SolanaRelayerGuard {
  private readonly db: DatabaseSync;
  private readonly dailySpendCapLamports: bigint;
  private readonly minFloatLamports: bigint;
  private readonly reservationTtlMs: number;

  constructor(opts: RelayerGuardOptions) {
    if (opts.dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(opts.dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(opts.dbPath, { timeout: 5000 });
    this.dailySpendCapLamports = opts.dailySpendCapLamports;
    this.minFloatLamports = opts.minFloatLamports;
    this.reservationTtlMs = opts.reservationTtlMs ?? 30_000;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS rate_limits (
        bucket_key TEXT PRIMARY KEY,
        window_start_ms INTEGER NOT NULL,
        hit_count INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS confidential_steps (
          step_key TEXT PRIMARY KEY,
          resource_id TEXT NOT NULL,
          phase TEXT NOT NULL CHECK (phase IN ('prep_in_flight', 'cpi_in_flight', 'settled', 'released')),
          signature TEXT,
          expires_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_conf_steps_resource ON confidential_steps(resource_id, phase);
        CREATE TABLE IF NOT EXISTS claim_reservations (
        resource_id TEXT PRIMARY KEY,
        state TEXT NOT NULL, -- 'in_flight' | 'reconciling' | 'settled'
        expires_at_ms INTEGER NOT NULL,
        signature TEXT,
        updated_at_ms INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS spend_ledger (
        reservation_id TEXT PRIMARY KEY,
        resource_id TEXT NOT NULL,
        state TEXT NOT NULL, -- 'reserved' | 'reconciling' | 'reconciled' | 'released'
        reserved_lamports TEXT NOT NULL,
        actual_lamports TEXT NOT NULL DEFAULT '0',
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_spend_ledger_created
        ON spend_ledger(created_at_ms);

      CREATE INDEX IF NOT EXISTS idx_spend_ledger_state
        ON spend_ledger(state);
    `);
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      if (this.db.isTransaction) {
        this.db.exec("ROLLBACK");
      }
      throw err;
    }
  }

  consumeRateLimit(rule: RateLimitRule, nowMs = Date.now()): RateLimitDecision {
    return this.withImmediateTx(() => {
      const row = this.db
        .prepare(
          "SELECT window_start_ms, hit_count FROM rate_limits WHERE bucket_key = ?"
        )
        .get(rule.bucketKey) as
        | { window_start_ms: number; hit_count: number }
        | undefined;

      if (!row || nowMs - row.window_start_ms >= rule.windowMs) {
        this.db
          .prepare(
            `INSERT INTO rate_limits (bucket_key, window_start_ms, hit_count)
             VALUES (?, ?, 1)
             ON CONFLICT(bucket_key) DO UPDATE SET
               window_start_ms = excluded.window_start_ms,
               hit_count = 1`
          )
          .run(rule.bucketKey, nowMs);

        return {
          allowed: true,
          remaining: Math.max(0, rule.limit - 1),
          resetAtMs: nowMs + rule.windowMs,
        };
      }

      if (row.hit_count >= rule.limit) {
        return {
          allowed: false,
          remaining: 0,
          resetAtMs: row.window_start_ms + rule.windowMs,
        };
      }

      const nextCount = row.hit_count + 1;
      this.db
        .prepare("UPDATE rate_limits SET hit_count = ? WHERE bucket_key = ?")
        .run(nextCount, rule.bucketKey);

      return {
        allowed: true,
        remaining: Math.max(0, rule.limit - nextCount),
        resetAtMs: row.window_start_ms + rule.windowMs,
      };
    });
  }

  isClaimSettled(resourceId: string): { settled: boolean; signature?: string | null } {
    const row = this.db
      .prepare("SELECT state, signature FROM claim_reservations WHERE resource_id = ?")
      .get(resourceId) as { state: string; signature: string | null } | undefined;

    if (row?.state === "settled") {
      return { settled: true, signature: row.signature };
    }
    return { settled: false };
  }

  reserveClaim(resourceId: string, nowMs = Date.now(), ttlMs?: number): ClaimReservationResult {
    const lockTtl = ttlMs ?? this.reservationTtlMs;
    return this.withImmediateTx(() => {
      const row = this.db
        .prepare(
          "SELECT state, expires_at_ms, signature FROM claim_reservations WHERE resource_id = ?"
        )
        .get(resourceId) as
        | { state: string; expires_at_ms: number; signature: string | null }
        | undefined;

      if (row?.state === "settled") {
        return { status: "already_settled", signature: row.signature };
      }

      if (row?.state === "reconciling") {
        return { status: "in_flight", expiresAtMs: row.expires_at_ms };
      }

      if (row?.state === "in_flight" && row.expires_at_ms > nowMs) {
        return { status: "in_flight", expiresAtMs: row.expires_at_ms };
      }

      const expiresAtMs = nowMs + lockTtl;
      this.db
        .prepare(
          `INSERT INTO claim_reservations (resource_id, state, expires_at_ms, signature, updated_at_ms)
           VALUES (?, 'in_flight', ?, NULL, ?)
           ON CONFLICT(resource_id) DO UPDATE SET
             state = 'in_flight',
             expires_at_ms = excluded.expires_at_ms,
             signature = NULL,
             updated_at_ms = excluded.updated_at_ms`
        )
        .run(resourceId, expiresAtMs, nowMs);

      return { status: "reserved" };
    });
  }

  markClaimReconciling(resourceId: string, holdMs = 120_000, nowMs = Date.now()): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `UPDATE claim_reservations
           SET state = 'reconciling', expires_at_ms = ?, updated_at_ms = ?
           WHERE resource_id = ? AND state IN ('in_flight', 'reconciling')`
        )
        .run(nowMs + holdMs, nowMs, resourceId);
    });
  }

  markClaimSettled(resourceId: string, signature: string, nowMs = Date.now()): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `INSERT INTO claim_reservations (resource_id, state, expires_at_ms, signature, updated_at_ms)
           VALUES (?, 'settled', 0, ?, ?)
           ON CONFLICT(resource_id) DO UPDATE SET
             state = 'settled',
             expires_at_ms = 0,
             signature = excluded.signature,
             updated_at_ms = excluded.updated_at_ms`
        )
        .run(resourceId, signature, nowMs);
    });
  }

  extendClaimReconciliationLock(resourceId: string, holdMs = 120_000, nowMs = Date.now()): void {
    this.markClaimReconciling(resourceId, holdMs, nowMs);
  }

  releaseClaimReservation(resourceId: string): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          "DELETE FROM claim_reservations WHERE resource_id = ? AND state IN ('in_flight', 'reconciling')"
        )
        .run(resourceId);
    });
  }

  private getActiveReservedLamports(nowMs: number): bigint {
    const rows = this.db
      .prepare(
        `SELECT state, reserved_lamports, expires_at_ms
         FROM spend_ledger
         WHERE state IN ('reserved', 'reconciling')`
      )
      .all() as Array<{
      state: string;
      reserved_lamports: string;
      expires_at_ms: number;
    }>;

    let total = BigInt(0);
    for (const row of rows) {
      if (row.state === "reconciling" || row.expires_at_ms > nowMs) {
        total += BigInt(row.reserved_lamports);
      }
    }
    return total;
  }

  private getRolling24hCommittedLamports(nowMs: number): bigint {
    const cutoffMs = nowMs - 86_400_000;
    const rows = this.db
      .prepare(
        `SELECT state, reserved_lamports, actual_lamports, expires_at_ms, created_at_ms
         FROM spend_ledger
         WHERE state IN ('reserved', 'reconciling', 'reconciled')`
      )
      .all() as Array<{
      state: string;
      reserved_lamports: string;
      actual_lamports: string;
      expires_at_ms: number;
      created_at_ms: number;
    }>;

    let total = BigInt(0);
    for (const row of rows) {
      // Uncertain reconciling rows stay counted until reconciled or released, even across 24h
      if (row.state === "reconciling") {
        total += BigInt(row.reserved_lamports);
        continue;
      }
      if (row.created_at_ms < cutoffMs) {
        continue;
      }
      if (row.state === "reconciled") {
        total += BigInt(row.actual_lamports);
      } else if (row.state === "reserved" && row.expires_at_ms > nowMs) {
        total += BigInt(row.reserved_lamports);
      }
    }
    return total;
  }

  reserveSpendBudget(params: {
    reservationId: string;
    resourceId: string;
    estimatedLamports: bigint;
    currentBalanceLamports: bigint;
    nowMs?: number;
  }): SpendReservationResult {
    const nowMs = params.nowMs ?? Date.now();
    return this.withImmediateTx(() => {
      const activeReservedLamports = this.getActiveReservedLamports(nowMs);
      const dailyUsedLamports = this.getRolling24hCommittedLamports(nowMs);

      if (
        params.currentBalanceLamports -
          activeReservedLamports -
          params.estimatedLamports <
        this.minFloatLamports
      ) {
        return {
          allowed: false,
          reason: "Relayer SOL float below safety threshold after active reservations",
          dailyUsedLamports,
          dailyCapLamports: this.dailySpendCapLamports,
        };
      }

      if (dailyUsedLamports + params.estimatedLamports > this.dailySpendCapLamports) {
        return {
          allowed: false,
          reason: "Relayer 24-hour sponsorship budget reached",
          dailyUsedLamports,
          dailyCapLamports: this.dailySpendCapLamports,
        };
      }

      this.db
        .prepare(
          `INSERT INTO spend_ledger (
             reservation_id, resource_id, state, reserved_lamports,
             actual_lamports, expires_at_ms, created_at_ms, updated_at_ms
           ) VALUES (?, ?, 'reserved', ?, '0', ?, ?, ?)`
        )
        .run(
          params.reservationId,
          params.resourceId,
          params.estimatedLamports.toString(),
          nowMs + this.reservationTtlMs,
          nowMs,
          nowMs
        );

      return {
        allowed: true,
        reservationId: params.reservationId,
        dailyUsedLamports: dailyUsedLamports + params.estimatedLamports,
        dailyCapLamports: this.dailySpendCapLamports,
      };
    });
  }

  markSpendReconciling(
    reservationId: string,
    holdMs = 120_000,
    nowMs = Date.now()
  ): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `UPDATE spend_ledger
           SET state = 'reconciling', expires_at_ms = ?, updated_at_ms = ?
           WHERE reservation_id = ? AND state IN ('reserved', 'reconciling')`
        )
        .run(nowMs + holdMs, nowMs, reservationId);
    });
  }

  extendSpendReconciliationLock(
    reservationId: string,
    holdMs = 120_000,
    nowMs = Date.now()
  ): void {
    this.markSpendReconciling(reservationId, holdMs, nowMs);
  }

  reconcileSpend(
    reservationId: string,
    actualNetLamports: bigint,
    nowMs = Date.now()
  ): void {
    const safeActual = actualNetLamports > BigInt(0) ? actualNetLamports : BigInt(0);
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `UPDATE spend_ledger
           SET state = 'reconciled', actual_lamports = ?, updated_at_ms = ?
           WHERE reservation_id = ?`
        )
        .run(safeActual.toString(), nowMs, reservationId);
    });
  }

  releaseSpendReservation(reservationId: string, nowMs = Date.now()): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `UPDATE spend_ledger
           SET state = 'released', actual_lamports = '0', updated_at_ms = ?
           WHERE reservation_id = ? AND state IN ('reserved', 'reconciling')`
        )
        .run(nowMs, reservationId);
    });
  }

  isAvailable(currentBalanceLamports: bigint, nowMs = Date.now()): boolean {
    const activeReservedLamports = this.getActiveReservedLamports(nowMs);
    const dailyUsedLamports = this.getRolling24hCommittedLamports(nowMs);
    return (
      currentBalanceLamports - activeReservedLamports >= this.minFloatLamports &&
      dailyUsedLamports < this.dailySpendCapLamports
    );
  }

  reserveConfidentialPhase(params: {
    stepKey: string;
    resourceId: string;
    phase: "prep_in_flight" | "cpi_in_flight";
    lockTtlMs?: number;
    nowMs?: number;
  }):
    | { status: "reserved" }
    | { status: "in_flight"; expiresAtMs: number }
    | { status: "already_settled"; signature: string | null } {
    const nowMs = params.nowMs ?? Date.now();
    const lockTtlMs = params.lockTtlMs ?? 120_000;

    return this.withImmediateTx(() => {
      const row = this.db
        .prepare(
          `SELECT phase, expires_at_ms, signature
           FROM confidential_steps
           WHERE step_key = ?`
        )
        .get(params.stepKey) as
        | {
            phase: "prep_in_flight" | "cpi_in_flight" | "settled" | "released";
            expires_at_ms: number;
            signature: string | null;
          }
        | undefined;

      if (row?.phase === "settled") {
        return { status: "already_settled", signature: row.signature };
      }

      if (
        row &&
        (row.phase === "prep_in_flight" || row.phase === "cpi_in_flight") &&
        row.expires_at_ms > nowMs
      ) {
        return { status: "in_flight", expiresAtMs: row.expires_at_ms };
      }

      const expiresAtMs = nowMs + lockTtlMs;
      this.db
        .prepare(
          `INSERT INTO confidential_steps (
             step_key, resource_id, phase, signature, expires_at_ms, updated_at_ms
           ) VALUES (?, ?, ?, NULL, ?, ?)
           ON CONFLICT(step_key) DO UPDATE SET
             resource_id = excluded.resource_id,
             phase = excluded.phase,
             signature = NULL,
             expires_at_ms = excluded.expires_at_ms,
             updated_at_ms = excluded.updated_at_ms`
        )
        .run(params.stepKey, params.resourceId, params.phase, expiresAtMs, nowMs);

      return { status: "reserved" };
    });
  }

  markConfidentialPhaseSettled(
    stepKey: string,
    signature: string,
    nowMs = Date.now()
  ): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `UPDATE confidential_steps
           SET phase = 'settled', signature = ?, expires_at_ms = 0, updated_at_ms = ?
           WHERE step_key = ?`
        )
        .run(signature, nowMs, stepKey);
    });
  }

  releaseConfidentialPhase(stepKey: string, nowMs = Date.now()): void {
    this.withImmediateTx(() => {
      this.db
        .prepare(
          `UPDATE confidential_steps
           SET phase = 'released', expires_at_ms = 0, updated_at_ms = ?
           WHERE step_key = ? AND phase IN ('prep_in_flight', 'cpi_in_flight')`
        )
        .run(nowMs, stepKey);
    });
  }

  close(): void {
    this.db.close();
  }
}

export function extractNetRelayerLamportSpend(params: {
  accountKeys: Array<{ toBase58(): string }>;
  feePayerBase58: string;
  preBalances: number[];
  postBalances: number[];
  fallbackFeeLamports?: number;
}): bigint {
  const idx = params.accountKeys.findIndex(
    (k) => k.toBase58() === params.feePayerBase58
  );
  if (
    idx >= 0 &&
    idx < params.preBalances.length &&
    idx < params.postBalances.length
  ) {
    const delta = BigInt(params.preBalances[idx]) - BigInt(params.postBalances[idx]);
    return delta > BigInt(0) ? delta : BigInt(0);
  }
  return BigInt(Math.max(0, params.fallbackFeeLamports ?? 5000));
}
