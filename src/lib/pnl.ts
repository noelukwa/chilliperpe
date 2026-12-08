import type { Fill } from "@/app/api/fills/route";
import { quoteSwap } from "@/lib/pm-amm-helpers";
import {
  basisFor,
  type Lot,
  type Position,
  type PulseMarket,
} from "@/lib/usePulse";

/** One held side of a round, marked to the pool's current exit price. */
export interface SideMark {
  side: "up" | "down";
  tokens: number;
  raw: number;
  /** USDC the pool would pay right now to sell the whole side (fees and slippage included). */
  value: number | null;
  /** USDC paid for the tokens still held, from on-chain fills (null while not indexed). */
  basis: number | null;
  pnl: number | null;
  pct: number | null;
  /** Buys of this side, for entry markers and the average entry price on the chart. */
  buys: Fill[];
}

export function markPositions(
  market: PulseMarket | null,
  pos: Position | undefined,
  lots: { yes?: Lot; no?: Lot } | undefined,
  now: number,
): SideMark[] {
  if (!market || !pos) return [];
  const live = !market.account.resolved && now > 0 && now < market.endTs;
  const out: SideMark[] = [];
  for (const side of ["up", "down"] as const) {
    const raw = side === "up" ? pos.yesRaw : pos.noRaw;
    if (raw <= 100) continue;
    const tokens = side === "up" ? pos.yes : pos.no;
    const lot = side === "up" ? lots?.yes : lots?.no;
    let value: number | null = null;
    if (live) {
      try {
        value =
          quoteSwap(
            market.account,
            side === "up" ? "yesToUsdc" : "noToUsdc",
            raw,
            now,
          ).out / 1e6;
      } catch {
        value = null;
      }
    }
    const basis = basisFor(lot, tokens);
    const pnl = value != null && basis != null ? value - basis : null;
    const pct = pnl != null && basis ? pnl / basis : null;
    out.push({
      side,
      tokens,
      raw,
      value,
      basis,
      pnl,
      pct,
      buys: (lot?.fills ?? []).filter((f) => f.kind === "buy"),
    });
  }
  return out;
}

export const fmtPct = (p: number) =>
  `${p >= 0 ? "+" : "−"}${Math.abs(p * 100).toFixed(1)}%`;
export const fmtSignedUsd = (n: number) =>
  `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;

/**
 * Pyth price at the moment of each of this browser's own trades, keyed by signature, so the
 * chart's entry line sits exactly where the trade was made. Trades made elsewhere fall back
 * to their minute's candle. Browser storage is only a convenience here: it may be empty.
 */
const ENTRY_KEY = "pulse-entry-prices";
export function saveEntryPrice(signature: string, price: number) {
  try {
    const all = JSON.parse(localStorage.getItem(ENTRY_KEY) ?? "{}") as Record<
      string,
      number
    >;
    all[signature] = price;
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - 200)))
      delete all[k];
    localStorage.setItem(ENTRY_KEY, JSON.stringify(all));
  } catch {}
}
export function entryPrices(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(ENTRY_KEY) ?? "{}") as Record<
      string,
      number
    >;
  } catch {
    return {};
  }
}
