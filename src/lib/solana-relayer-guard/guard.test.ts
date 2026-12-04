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

  const g2 = new SolanaRelayerGuard({
    dbPath,
    dailySpendCapLamports: BigInt(100_000_000),
    minFloatLamports: BigInt(50_000_000),
  });
  assert.equal(
    g2.consumeRateLimit({ bucketKey: "ip:1.2.3.4", limit: 2, windowMs: 60_000 }, now + 2000).allowed,
    false
  );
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

test("accounts for active reservations in float floor and keeps uncertain spend locked", () => {
  const guard = new SolanaRelayerGuard({
    dbPath: ":memory:",
    dailySpendCapLamports: BigInt(20_000_000),
    minFloatLamports: BigInt(50_000_000),
    reservationTtlMs: 30_000,
  });

  // Balance is 53,500,000; min float is 50,000,000 -> only 3,500,000 headroom
  const r1 = guard.reserveSpendBudget({
    reservationId: "res_1",
    resourceId: "pda_1",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: BigInt(53_500_000),
    nowMs: 10_000,
  });
  assert.equal(r1.allowed, true);

  // Second concurrent SPL claim would push balance down to 49,300,000 (< 50,000,000 floor)
  const r2 = guard.reserveSpendBudget({
    reservationId: "res_2",
    resourceId: "pda_2",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: BigInt(53_500_000),
    nowMs: 10_500,
  });
  assert.equal(r2.allowed, false);

  // Simulate uncertain broadcast past initial 30s TTL
  guard.extendSpendReconciliationLock("res_1", 120_000, 11_000);
  const pastInitialTtl = guard.reserveSpendBudget({
    reservationId: "res_3",
    resourceId: "pda_3",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: BigInt(53_500_000),
    nowMs: 45_000,
  });
  assert.equal(pastInitialTtl.allowed, false);

  // Reconcile actual net spend from preBalances/postBalances
  const actualNet = extractNetRelayerLamportSpend({
    accountKeys: [{ toBase58: () => "relayer_pk" }, { toBase58: () => "other_pk" }],
    feePayerBase58: "relayer_pk",
    preBalances: [53_500_000, 0],
    postBalances: [52_650_000, 0],
  });
  assert.equal(actualNet, BigInt(850_000));
  guard.reconcileSpend("res_1", actualNet, 46_000);
  guard.close();
});
