const BASE58_REGEX = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export type RouteMode = "standard" | "extended";

export interface RouteDefinition {
  id: RouteMode;
  name: string;
  subtitle: string;
  intermediateLabel: string;
  coin: string;
  network: string;
  estMinutes: string;
}

export const ROUTES: Record<RouteMode, RouteDefinition> = {
  standard: {
    id: "standard",
    name: "Fast Private Route",
    subtitle: "Quick cross-chain hop to break wallet links",
    intermediateLabel: "USDC (Arbitrum)",
    coin: "usdc",
    network: "arbitrum",
    estMinutes: "~3-5 min",
  },
  extended: {
    id: "extended",
    name: "Deep Private Route",
    subtitle: "Separates funds via an external UTXO chain",
    intermediateLabel: "LTC (Litecoin)",
    coin: "ltc",
    network: "mainnet",
    estMinutes: "~12-18 min",
  },
};

export function isValidSolanaAddress(address: string): boolean {
  if (!address || typeof address !== "string") return false;
  return BASE58_REGEX.test(address.trim());
}

export function splitAddressChecksum(address: string): {
  prefix: string;
  middle: string;
  suffix: string;
} {
  const clean = address.trim();
  if (clean.length < 10) return { prefix: clean, middle: "", suffix: "" };
  return {
    prefix: clean.slice(0, 4),
    middle: clean.slice(4, -4),
    suffix: clean.slice(-4),
  };
}

export function encodeRecoveryRef(leg1Id: string, leg2Id: string, mode: RouteMode): string {
  const payload = JSON.stringify({ a: leg1Id, b: leg2Id, m: mode });
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeRecoveryRef(
  ref: string
): { leg1Id: string; leg2Id: string; mode: RouteMode } | null {
  try {
    const raw = Buffer.from(ref, "base64url").toString("utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed.a === "string" && typeof parsed.b === "string") {
      return {
        leg1Id: parsed.a,
        leg2Id: parsed.b,
        mode: parsed.m === "extended" ? "extended" : "standard",
      };
    }
    return null;
  } catch {
    return null;
  }
}

const MAX_RATE_KEYS = 10_000;
const rateWindow = new Map<string, number[]>();

function sweepRateWindow(now: number, maxWindowMs: number): void {
  for (const [k, stamps] of rateWindow.entries()) {
    const active = stamps.filter((t) => now - t < maxWindowMs);
    if (active.length === 0) {
      rateWindow.delete(k);
    } else {
      rateWindow.set(k, active);
    }
  }
}

export function checkRateLimit(
  key: string,
  maxRequests = 4,
  windowMs = 60_000
): boolean {
  const now = Date.now();
  if (!rateWindow.has(key) && rateWindow.size >= MAX_RATE_KEYS) {
    sweepRateWindow(now, windowMs);
    if (rateWindow.size >= MAX_RATE_KEYS) {
      const oldest = rateWindow.keys().next().value;
      if (oldest !== undefined) rateWindow.delete(oldest);
    }
  }
  const timestamps = (rateWindow.get(key) || []).filter((t) => now - t < windowMs);
  if (timestamps.length >= maxRequests) {
    rateWindow.set(key, timestamps);
    return false;
  }
  timestamps.push(now);
  rateWindow.set(key, timestamps);
  return true;
}
