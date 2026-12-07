import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SpendGuard, SpendLimitError } from "../src/spend-guard.ts";

describe("SpendGuard", () => {
  it("enforces per-link cap atomically", () => {
    const guard = new SpendGuard({
      maxPerLinkRaw: 10_000_000n,
      maxWindowRaw: 50_000_000n,
    });
    assert.throws(() => guard.reserve(10_000_001n), SpendLimitError);
    const res = guard.reserve(5_000_000n);
    guard.commit(res.id);
    assert.equal(guard.spentInWindow(), 5_000_000n);
    guard.close();
  });

  it("prevents concurrent burst reservations from exceeding rolling cap", async () => {
    const guard = new SpendGuard({
      maxPerLinkRaw: 10_000_000n,
      maxWindowRaw: 25_000_000n,
    });

    const attempts = Array.from({ length: 5 }, () =>
      Promise.resolve().then(() => {
        try {
          const r = guard.reserve(10_000_000n);
          guard.commit(r.id);
          return "ok";
        } catch (err) {
          return err instanceof SpendLimitError ? "capped" : "err";
        }
      })
    );

    const results = await Promise.all(attempts);
    assert.equal(results.filter((x) => x === "ok").length, 2);
    assert.equal(results.filter((x) => x === "capped").length, 3);
    assert.equal(guard.spentInWindow(), 20_000_000n);
    guard.close();
  });

  it("persists across guard restarts and releases failed reservations", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hushsend-guard-"));
    const dbPath = path.join(tmpDir, "spend.sqlite");

    const g1 = new SpendGuard({
      dbPath,
      maxPerLinkRaw: 10_000_000n,
      maxWindowRaw: 20_000_000n,
    });
    const r1 = g1.reserve(10_000_000n);
    g1.commit(r1.id);

    const failed = g1.reserve(8_000_000n);
    g1.release(failed.id);
    g1.close();

    const g2 = new SpendGuard({
      dbPath,
      maxPerLinkRaw: 10_000_000n,
      maxWindowRaw: 20_000_000n,
    });
    assert.equal(g2.spentInWindow(), 10_000_000n);
    const r2 = g2.reserve(10_000_000n);
    g2.commit(r2.id);
    assert.throws(() => g2.reserve(1_000_000n), SpendLimitError);
    g2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
