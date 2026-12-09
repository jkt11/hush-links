import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  SolanaRelayerGuard,
  extractNetRelayerLamportSpend,
} from "./index";

const DAY_MS = 86_400_000;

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

test("enforces in-flight reservation, reconciling lock, and terminal settlement lock", () => {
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

  guard.markClaimReconciling("pda_123", 120_000, 3000);
  const duringReconcile = guard.reserveClaim("pda_123", 200_000);
  assert.equal(duringReconcile.status, "in_flight");

  guard.markClaimSettled("pda_123", "sig_abc", 205_000);
  const afterSettled = guard.reserveClaim("pda_123", 250_000);
  assert.equal(afterSettled.status, "already_settled");
  guard.close();
});

test("accounts for active reservations in float floor and keeps pre-broadcast reconciling spend locked", () => {
  const guard = new SolanaRelayerGuard({
    dbPath: ":memory:",
    dailySpendCapLamports: BigInt(20_000_000),
    minFloatLamports: BigInt(50_000_000),
    reservationTtlMs: 30_000,
  });

  const r1 = guard.reserveSpendBudget({
    reservationId: "res_1",
    resourceId: "pda_1",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: BigInt(53_500_000),
    nowMs: 10_000,
  });
  assert.equal(r1.allowed, true);

  const r2 = guard.reserveSpendBudget({
    reservationId: "res_2",
    resourceId: "pda_2",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: BigInt(53_500_000),
    nowMs: 10_500,
  });
  assert.equal(r2.allowed, false);

  guard.markSpendReconciling("res_1", 120_000, 11_000);
  const pastInitialTtl = guard.reserveSpendBudget({
    reservationId: "res_3",
    resourceId: "pda_3",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: BigInt(53_500_000),
    nowMs: 45_000,
  });
  assert.equal(pastInitialTtl.allowed, false);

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

test("enforces daily cap across concurrent reservations, replaces estimate on reconcile, expires old spend, and keeps reconciling past 24h", () => {
  const guard = new SolanaRelayerGuard({
    dbPath: ":memory:",
    dailySpendCapLamports: BigInt(5_000_000),
    minFloatLamports: BigInt(10_000_000),
    reservationTtlMs: 30_000,
  });
  const bal = BigInt(200_000_000);
  const t0 = 1_700_000_000_000;

  // Two concurrent 2.1M reservations = 4.2M used; third 2.1M exceeds 5.0M daily cap
  const c1 = guard.reserveSpendBudget({
    reservationId: "c1",
    resourceId: "p1",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: bal,
    nowMs: t0,
  });
  const c2 = guard.reserveSpendBudget({
    reservationId: "c2",
    resourceId: "p2",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: bal,
    nowMs: t0 + 100,
  });
  const c3Blocked = guard.reserveSpendBudget({
    reservationId: "c3",
    resourceId: "p3",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: bal,
    nowMs: t0 + 200,
  });
  assert.equal(c1.allowed, true);
  assert.equal(c2.allowed, true);
  assert.equal(c3Blocked.allowed, false);

  // Reconcile c1 at 600,000 actual net spend and release c2 -> 600,000 used, 4.4M remaining
  guard.reconcileSpend("c1", BigInt(600_000), t0 + 500);
  guard.releaseSpendReservation("c2", t0 + 500);

  const c3Allowed = guard.reserveSpendBudget({
    reservationId: "c3",
    resourceId: "p3",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: bal,
    nowMs: t0 + 600,
  });
  assert.equal(c3Allowed.allowed, true);
  guard.reconcileSpend("c3", BigInt(2_100_000), t0 + 700);
  // Total reconciled in window = 2,700,000

  // Uncertain spend marked reconciling remains counted even after 24h until reconciled
  const stuckUncertain = guard.reserveSpendBudget({
    reservationId: "stuck",
    resourceId: "p_stuck",
    estimatedLamports: BigInt(2_100_000),
    currentBalanceLamports: bal,
    nowMs: t0 + 800,
  });
  assert.equal(stuckUncertain.allowed, true);
  guard.markSpendReconciling("stuck", 120_000, t0 + 850);
  // Now 2,700,000 + 2,100,000 = 4,800,000 committed; another 2,100,000 fails
  assert.equal(
    guard.reserveSpendBudget({
      reservationId: "after_stuck",
      resourceId: "p_after_stuck",
      estimatedLamports: BigInt(2_100_000),
      currentBalanceLamports: bal,
      nowMs: t0 + 900,
    }).allowed,
    false
  );

  // Advance past 24h: reconciled c1 & c3 expire from rolling window, but reconciling 'stuck' stays counted
  const later = t0 + DAY_MS + 10_000;
  assert.equal(
    guard.reserveSpendBudget({
      reservationId: "day2_over",
      resourceId: "p_d2_over",
      estimatedLamports: BigInt(3_000_000),
      currentBalanceLamports: bal,
      nowMs: later,
    }).allowed,
    false
  );

  // Once 'stuck' is reconciled at 10,000 lamports, 2,100,000 fits easily on day 2
  guard.reconcileSpend("stuck", BigInt(10_000), later + 100);
  assert.equal(
    guard.reserveSpendBudget({
      reservationId: "day2_ok",
      resourceId: "p_d2_ok",
      estimatedLamports: BigInt(2_100_000),
      currentBalanceLamports: bal,
      nowMs: later + 200,
    }).allowed,
    true
  );
  guard.close();
});

test("enforces atomic rate limits, busy claim locks, and float floor under parallel calls", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relayer-guard-stress-"));
  const dbPath = path.join(tmpDir, "stress.db");
  const now = 1_700_000_000_000;

  const guard = new SolanaRelayerGuard({
    dbPath,
    dailySpendCapLamports: BigInt(40_000_000),
    minFloatLamports: BigInt(50_000_000),
    reservationTtlMs: 30_000,
  });

  try {
    // 1. Parallel rate-limit burst: exactly 5 out of 25 calls allowed
    const rateResults = await Promise.all(
      Array.from({ length: 25 }, () =>
        Promise.resolve(
          guard.consumeRateLimit(
            { bucketKey: "link:stress-pda", limit: 5, windowMs: 600_000 },
            now
          )
        )
      )
    );
    const rateAllowed = rateResults.filter((r) => r.allowed).length;
    assert.equal(rateAllowed, 5);
    assert.equal(rateResults.length - rateAllowed, 20);

    // 2. Parallel claim reservation burst: 1 reserved, 11 busy (in_flight)
    const claimResults = await Promise.all(
      Array.from({ length: 12 }, () =>
        Promise.resolve(guard.reserveClaim("pda-concurrent-1", now))
      )
    );
    const reservedCount = claimResults.filter((r) => r.status === "reserved").length;
    const busyCount = claimResults.filter((r) => r.status === "in_flight").length;
    assert.equal(reservedCount, 1);
    assert.equal(busyCount, 11);

    // 3. Float floor check: balance is 52,000,000 with 50,000,000 min floor (only 2,000,000 headroom)
    const floorResults = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        Promise.resolve(
          guard.reserveSpendBudget({
            reservationId: `floor-${idx}`,
            resourceId: `res-floor-${idx}`,
            estimatedLamports: BigInt(15_000_000),
            currentBalanceLamports: BigInt(52_000_000),
            nowMs: now,
          })
        )
      )
    );
    assert.equal(floorResults.filter((r) => r.allowed).length, 0);

    // 4. Daily cap check under parallel reservations: 40,000,000 cap with 15,000,000 each -> max 2 allowed
    const capResults = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        Promise.resolve(
          guard.reserveSpendBudget({
            reservationId: `cap-${idx}`,
            resourceId: `res-cap-${idx}`,
            estimatedLamports: BigInt(15_000_000),
            currentBalanceLamports: BigInt(120_000_000),
            nowMs: now + 100,
          })
        )
      )
    );
    assert.equal(capResults.filter((r) => r.allowed).length, 2);
  } finally {
    guard.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tracks multi-step confidential claim and recall phases with TTL and settlement idempotency", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relayer-guard-conf-"));
  const dbPath = path.join(tmpDir, "conf.db");
  const t0 = 1_700_000_000_000;

  const guard = new SolanaRelayerGuard({
    dbPath,
    dailySpendCapLamports: BigInt(40_000_000),
    minFloatLamports: BigInt(50_000_000),
    reservationTtlMs: 30_000,
  });

  try {
    const prepKey = "pda-conf-1:claim:prep";
    const cpiKey = "pda-conf-1:claim:cpi";

    assert.equal(
      guard.reserveConfidentialPhase({
        stepKey: prepKey,
        resourceId: "pda-conf-1:claim",
        phase: "prep_in_flight",
        lockTtlMs: 10_000,
        nowMs: t0,
      }).status,
      "reserved"
    );
    assert.equal(
      guard.reserveConfidentialPhase({
        stepKey: prepKey,
        resourceId: "pda-conf-1:claim",
        phase: "prep_in_flight",
        lockTtlMs: 10_000,
        nowMs: t0 + 1_000,
      }).status,
      "in_flight"
    );

    guard.releaseConfidentialPhase(prepKey, t0 + 2_000);
    assert.equal(
      guard.reserveConfidentialPhase({
        stepKey: prepKey,
        resourceId: "pda-conf-1:claim",
        phase: "prep_in_flight",
        lockTtlMs: 10_000,
        nowMs: t0 + 2_500,
      }).status,
      "reserved"
    );

    guard.markConfidentialPhaseSettled(prepKey, "prepSig111", t0 + 3_000);
    assert.deepEqual(
      guard.reserveConfidentialPhase({
        stepKey: prepKey,
        resourceId: "pda-conf-1:claim",
        phase: "prep_in_flight",
        lockTtlMs: 10_000,
        nowMs: t0 + 20_000,
      }),
      { status: "already_settled", signature: "prepSig111" }
    );

    assert.equal(
      guard.reserveConfidentialPhase({
        stepKey: cpiKey,
        resourceId: "pda-conf-1:claim",
        phase: "cpi_in_flight",
        lockTtlMs: 60_000,
        nowMs: t0 + 3_500,
      }).status,
      "reserved"
    );
    guard.markConfidentialPhaseSettled(cpiKey, "cpiSig222", t0 + 4_000);
    assert.deepEqual(
      guard.reserveConfidentialPhase({
        stepKey: cpiKey,
        resourceId: "pda-conf-1:claim",
        phase: "cpi_in_flight",
        lockTtlMs: 60_000,
        nowMs: t0 + 5_000,
      }),
      { status: "already_settled", signature: "cpiSig222" }
    );
  } finally {
    guard.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
