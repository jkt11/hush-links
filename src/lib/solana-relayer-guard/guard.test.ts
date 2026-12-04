import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  SolanaRelayerGuard,
  extractNetRelayerLamportSpend,
} from "./index";

test("persists rate-limit counters across SQLite re-opens", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relayer-guard-"));
  const dbPath = path.join(tmpDir, "guard.db");
  const now = 1_700_000_000_000;

  const g1 = new SolanaRelayerGuard({
    dbPath,
    dailySpendCapLamports: BigInt(100_000_000),
    minFloatLamports: BigInt(50_000_000),
  });
  assert.equal(
    g1.consumeRateLimit({ bucketKey: "ip:1.2.3.4", limit: 2, windowMs: 60_000 }, now).allowed,
    true
  );
  assert.equal(
    g1.consumeRateLimit({ bucketKey: "ip:1.2.3.4", limit: 2, windowMs: 60_000 }, now + 1000).allowed,
    true
  );
  g1.close();

  // Reopen database to verify persistence across process restarts
  const g2 = new SolanaRelayerGuard({
    dbPath,
    dailySpendCapLamports: BigInt(100_000_000),
    minFloatLamports: BigInt(50_000_000),
  });
  assert.equal(
    g2.consumeRateLimit({ bucketKey: "ip:1.2.3.4", limit: 2, windowMs: 60_000 }, now + 2000).allowed,
    false
  );
  // Window expiration resets counter
  assert.equal(
    g2.consumeRateLimit({ bucketKey: "ip:1.2.3.4", limit: 2, windowMs: 60_000 }, now + 61_000).allowed,
    true
  );
  g2.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("enforces in-flight reservation and terminal settlement lock", () => {
  const guard = new SolanaRelayerGuard({
    dbPath: ":memory:",
    dailySpendCapLamports: BigInt(100_000_000),
    minFloatLamports: BigInt(50_000_000),
    reservationTtlMs: 30_000,
  });

  const first = guard.reserveClaim("pda_123", 1000);
  assert.equal(first.status, "reserved");

  const duplicate = guard.reserveClaim("pda_123", 2000);
  assert.equal(duplicate.status, "in_flight");

  guard.markClaimSettled("pda_123", "sig_abc", 3000);
  const afterSettled = guard.reserveClaim("pda_123", 40_000);
  assert.equal(afterSettled.status, "already_settled");
  guard.close();
});

test("enforces float floor, 24h budget reservation, and post-tx reconciliation", () => {
  const guard = new SolanaRelayerGuard({
    dbPath: ":memory:",
    dailySpendCapLamports: BigInt(5_000_000),
    minFloatLamports: BigInt(50_000_000),
  });

  // Rejects when float would drop below minFloatLamports
  const lowFloat = guard.reserveSpendBudget({
    reservationId: "res_low",
    resourceId: "pda_1",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: BigInt(51_000_000),
    nowMs: 10_000,
  });
  assert.equal(lowFloat.allowed, false);

  // Reserves two concurrent SPL claims (4.2M lamports total <= 5.0M cap)
  const r1 = guard.reserveSpendBudget({
    reservationId: "res_1",
    resourceId: "pda_1",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: BigInt(200_000_000),
    nowMs: 10_000,
  });
  const r2 = guard.reserveSpendBudget({
    reservationId: "res_2",
    resourceId: "pda_2",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: BigInt(200_000_000),
    nowMs: 10_500,
  });
  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);

  // Third concurrent SPL claim exceeds 5.0M daily cap while r1/r2 are reserved
  const r3 = guard.reserveSpendBudget({
    reservationId: "res_3",
    resourceId: "pda_3",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: BigInt(200_000_000),
    nowMs: 11_000,
  });
  assert.equal(r3.allowed, false);

  // Reconcile actual net spend from preBalances/postBalances (ATA rent minus closed vault rent)
  const actualNet = extractNetRelayerLamportSpend({
    accountKeys: [{ toBase58: () => "relayer_pk" }, { toBase58: () => "other_pk" }],
    feePayerBase58: "relayer_pk",
    preBalances: [200_000_000, 0],
    postBalances: [199_150_000, 0],
  });
  assert.equal(actualSpendCheck(actualNet), BigInt(850_000));
  guard.reconcileSpend("res_1", actualNet, 12_000);

  // Now r3 fits within the 5.0M daily cap (850k + 2.1M + 2.1M = 5.05M -> still over; release r2 -> fits)
  guard.releaseSpendReservation("res_2", 12_500);
  const r3Retry = guard.reserveSpendBudget({
    reservationId: "res_3",
    resourceId: "pda_3",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: BigInt(200_000_000),
    nowMs: 13_000,
  });
  assert.equal(r3Retry.allowed, true);
  guard.close();
});

function actualSpendCheck(v: bigint): bigint {
  return v;
}
