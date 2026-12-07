import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface SpendGuardOptions {
  dbPath?: string;
  maxPerLinkRaw: bigint;
  maxWindowRaw: bigint;
  windowSeconds?: number;
}

export interface Reservation {
  id: number;
  amountRaw: bigint;
}

export class SpendLimitError extends Error {
  readonly code = "SPEND_LIMIT_EXCEEDED";
  constructor(message: string) {
    super(message);
    this.name = "SpendLimitError";
  }
}

export class SpendGuard {
  private readonly db: DatabaseSync;
  private readonly maxPerLinkRaw: bigint;
  private readonly maxWindowRaw: bigint;
  private readonly windowSeconds: number;

  constructor(opts: SpendGuardOptions) {
    this.maxPerLinkRaw = opts.maxPerLinkRaw;
    this.maxWindowRaw = opts.maxWindowRaw;
    this.windowSeconds = opts.windowSeconds ?? 86_400;

    const dbPath = opts.dbPath || ":memory:";
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS spend_reservations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        amount_raw TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('reserved', 'committed', 'released')),
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_spend_created_at ON spend_reservations(created_at, status);
    `);
  }

  private activeWindowTotal(nowSec: number): bigint {
    const cutoff = nowSec - this.windowSeconds;
    const rows = this.db
      .prepare(
        `SELECT amount_raw FROM spend_reservations
         WHERE created_at >= ? AND status IN ('reserved', 'committed')`
      )
      .all(cutoff) as Array<{ amount_raw: string }>;

    let total = 0n;
    for (const row of rows) {
      total += BigInt(row.amount_raw);
    }
    return total;
  }

  reserve(amountRaw: bigint): Reservation {
    if (amountRaw <= 0n) {
      throw new Error("amount must be greater than 0");
    }
    if (amountRaw > this.maxPerLinkRaw) {
      throw new SpendLimitError(
        `Requested ${amountRaw.toString()} raw units exceeds per-link cap (${this.maxPerLinkRaw.toString()})`
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const currentTotal = this.activeWindowTotal(nowSec);
      if (currentTotal + amountRaw > this.maxWindowRaw) {
        throw new SpendLimitError(
          `Rolling window spend cap (${this.maxWindowRaw.toString()} raw units) would be exceeded`
        );
      }

      const info = this.db
        .prepare(
          `INSERT INTO spend_reservations (amount_raw, status, created_at)
           VALUES (?, 'reserved', ?)`
        )
        .run(amountRaw.toString(), nowSec);

      this.db.exec("COMMIT");
      return { id: Number(info.lastInsertRowid), amountRaw };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  commit(reservationId: number): void {
    this.db
      .prepare(`UPDATE spend_reservations SET status = 'committed' WHERE id = ? AND status = 'reserved'`)
      .run(reservationId);
  }

  release(reservationId: number): void {
    this.db
      .prepare(`UPDATE spend_reservations SET status = 'released' WHERE id = ? AND status = 'reserved'`)
      .run(reservationId);
  }

  spentInWindow(): bigint {
    return this.activeWindowTotal(Math.floor(Date.now() / 1000));
  }

  close(): void {
    this.db.close();
  }
}
