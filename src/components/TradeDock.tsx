"use client";
import { useMemo, useState } from "react";
import { mapAnchorError, type PmAmmClient } from "@pm-amm/sdk";
import { buyImpact, marketState, minOutput, quoteSwap } from "@/lib/pm-amm-helpers";
import type { PulseMarket } from "@/lib/usePulse";
import { fmtPct, fmtSignedUsd, saveEntryPrice, type SideMark } from "@/lib/pnl";
import { buyCloseSecs, fairUpProbability } from "@/lib/pulse";

const PRESETS = [5, 25, 100];
const usd = (n: number, d = 2) =>
  `$${n.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
const hhmm = (ts: number) => new Date(ts * 1000).toISOString().slice(11, 16);

function countdown(secs: number) {
  if (secs <= 0) return "00:00";
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  return h
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** The side the profit preview describes: the hovered one, else the side the model favours. */
const previewSideFor = (hovered: "up" | "down" | null, edge: number | null) =>
  hovered ?? (edge != null && edge < -0.02 ? "down" : "up");
const cents = (p: number) => `${Math.round(p * 100)}¢`;

export interface TradeDockProps {
  market: PulseMarket | null;
  livePrice: number | null;
  annualizedVol: number;
  /** Pool value in USDC, for the "large stake" warning. */
  poolUsd: number;
  now: number;
  client: PmAmmClient | null;
  /** Held sides of this round, marked to the pool (see markPositions). */
  marks: SideMark[];
  usdcBalance: number | null;
  ready: boolean;
  onTraded: () => void;
  /** A side was sold: hide it right away, before balances refresh. */
  onClosed: (m: SideMark) => void;
  onNotify: (toast: { kind: "ok" | "err"; text: string; sig?: string }) => void;
}

export function TradeDock({
  market,
  livePrice,
  annualizedVol,
  poolUsd,
  now,
  client,
  marks,
  usdcBalance,
  ready,
  onTraded,
  onClosed,
  onNotify,
}: TradeDockProps) {
  const [stake, setStake] = useState(25);
  const [hoveredSide, setHoveredSide] = useState<"up" | "down" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const effectiveNow = now || market?.startTs || 0;
  const state = useMemo(
    () => (market ? marketState(market.account, effectiveNow) : null),
    [market, effectiveNow],
  );
  const live = Boolean(
    market && !market.account.resolved && (now === 0 || now < market.endTs),
  );
  const up = state?.price ?? 0.5;

  const fairUp = useMemo(() => {
    if (!market || !live || livePrice == null || now === 0 || !state)
      return null;
    return fairUpProbability(
      livePrice,
      market.strike,
      state.secondsLeft,
      annualizedVol,
    );
  }, [market, live, livePrice, now, state, annualizedVol]);

  const edge = fairUp != null ? fairUp - up : null;

  const quotes = useMemo(() => {
    if (!market || !live || now === 0) return null;
    try {
      const raw = stake * 1_000_000;
      return {
        up: quoteSwap(market.account, "usdcToYes", raw, now),
        down: quoteSwap(market.account, "usdcToNo", raw, now),
      };
    } catch {
      return null;
    }
  }, [market, live, stake, now]);

  const priced = marks.filter((m) => m.pnl != null && m.basis != null);
  const totalPnl =
    priced.length === marks.length && marks.length > 0
      ? priced.reduce((t, m) => t + (m.pnl ?? 0), 0)
      : null;
  const totalBasis = priced.reduce((t, m) => t + (m.basis ?? 0), 0);
  const totalPct =
    totalPnl != null && totalBasis > 0 ? totalPnl / totalBasis : null;

  // What this stake does to the pool for the side being previewed
  const impact = useMemo(() => {
    if (!market || !live || now === 0) return null;
    try {
      return buyImpact(
        market.account,
        previewSideFor(hoveredSide, edge) === "up" ? "usdcToYes" : "usdcToNo",
        stake * 1_000_000,
        now,
      );
    } catch {
      return null;
    }
  }, [market, live, now, stake, hoveredSide, edge]);
  const exitNow = impact ? impact.exitNow / 1e6 : null;
  const roundTrip = exitNow != null ? exitNow / stake - 1 : null;
  const move = impact ? impact.after - impact.before : 0;
  // Thin pool: the buy alone moves the price 10¢+, or selling straight back loses 10%+
  const heavy =
    impact != null && (move >= 0.1 || (roundTrip != null && roundTrip <= -0.1));
  // Largest whole-dollar stake that moves this side by at most 5¢
  const suggested = useMemo(() => {
    if (!heavy || !market || now === 0) return null;
    const dir = previewSideFor(hoveredSide, edge) === "up" ? "usdcToYes" : "usdcToNo";
    const moves = (dollars: number) => {
      const i = buyImpact(market.account, dir, dollars * 1_000_000, now);
      return i.after - i.before;
    };
    try {
      let lo = 0;
      let hi = stake;
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (moves(mid) <= 0.05) lo = mid;
        else hi = mid;
      }
      return lo >= 1 ? lo : null;
    } catch {
      return null;
    }
  }, [heavy, market, now, stake, hoveredSide, edge]);

  // Buying stops near the close (the pool is nearly drained); cashing out stays open
  const closeIn = market && now > 0 ? market.endTs - now : null;
  const buyWindow = market ? buyCloseSecs(market.cadence) : 60;
  const buysOpen = live && (closeIn == null || closeIn > buyWindow);

  const insufficientBalance = usdcBalance != null && stake > usdcBalance;

  // Hero profit preview (IQ Option "+83% / +$83" readout)
  const previewSide = previewSideFor(hoveredSide, edge);
  const previewQuote = quotes?.[previewSide] ?? null;
  const previewPayout = previewQuote ? previewQuote.out / 1e6 : null;
  const previewProfit = previewPayout != null ? previewPayout - stake : null;
  const previewRoi =
    previewProfit != null ? Math.round((previewProfit / stake) * 100) : null;

  async function run(label: string, fn: () => Promise<string>, ok: string) {
    if (!client) return;
    setBusy(label);
    try {
      const sig = await fn();
      onNotify({ kind: "ok", text: ok, sig });
      onTraded();
    } catch (e) {
      const err = mapAnchorError(e);
      onNotify({
        kind: "err",
        text: err
          ? err.name === "SlippageExceeded"
            ? "Price moved. Try again."
            : `${err.name}${err.msg ? `: ${err.msg}` : ""}`
          : e instanceof Error
            ? e.message.split("\n")[0]
            : String(e),
      });
    } finally {
      setBusy(null);
    }
  }

  const buy = (side: "up" | "down") => {
    if (!market) return;
    const dir = side === "up" ? "usdcToYes" : "usdcToNo";
    const raw = stake * 1_000_000;
    const at = livePrice;
    run(
      side,
      async () => {
        const sig = await client!.send.swap(
          market.pda,
          dir,
          raw,
          minOutput(quoteSwap(market.account, dir, raw)),
        );
        if (at != null) saveEntryPrice(sig, at);
        return sig;
      },
      `${side === "up" ? "Long" : "Short"} ${usd(stake, 0)} · SOL ${market.cadence}`,
    );
  };

  const sell = (m: SideMark) => {
    const dir = m.side === "up" ? "yesToUsdc" : "noToUsdc";
    return client!.send.swap(
      market!.pda,
      dir,
      m.raw,
      minOutput(quoteSwap(market!.account, dir, m.raw)),
    );
  };

  const cashOut = (side: "up" | "down") => {
    const m = marks.find((x) => x.side === side);
    if (!market || !m) return;
    run(
      `sell-${side}`,
      async () => {
        const sig = await sell(m);
        onClosed(m);
        return sig;
      },
      m.value != null ? `Cashed out ${usd(m.value)}` : "Position closed",
    );
  };

  const cashOutAll = () => {
    if (!market || marks.length === 0) return;
    const total = marks.reduce((t, m) => t + (m.value ?? 0), 0);
    run(
      "sell-all",
      async () => {
        let sig = "";
        for (const m of marks) {
          sig = await sell(m);
          onClosed(m);
        }
        return sig;
      },
      `Cashed out ${usd(total)}`,
    );
  };

  const adjustStake = (delta: number) => {
    setStake((cur) => Math.max(1, Math.min(500, cur + delta)));
  };

  const upPayout = quotes?.up ? quotes.up.out / 1e6 : null;
  const downPayout = quotes?.down ? quotes.down.out / 1e6 : null;

  return (
    <aside className="glass-chrome thin-scroll flex max-h-[58dvh] w-full shrink-0 flex-col gap-2 overflow-y-auto rounded-lg p-2 md:max-h-none md:w-[238px] md:gap-3 md:p-3.5 xl:w-[268px]">
      {/* Amount / Stake Well */}
      <div className="glass-well flex items-center justify-between gap-2 rounded-md p-1.5 md:block md:p-3">
        <div className="flex items-center justify-between">
          <span className="type-micro hidden text-[10px] font-semibold uppercase text-white/45 md:inline">
            Amount
          </span>
          <div className="flex gap-1">
            {PRESETS.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setStake(p)}
                className={`pressable rounded-md px-2 py-1.5 font-mono text-[11px] tabular-nums md:px-1.5 md:py-0.5 md:text-[10px] ${
                  stake === p
                    ? "bg-white text-black font-semibold"
                    : "bg-white/[0.06] text-white/60 hover:text-white"
                }`}
              >
                ${p}
              </button>
            ))}
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 md:mt-2">
          <button
            type="button"
            aria-label="Decrease stake"
            onClick={() => adjustStake(stake <= 10 ? -1 : -5)}
            className="pressable flex h-8 w-8 items-center justify-center rounded-md bg-white/[0.07] text-base text-white/80 hover:bg-white/[0.12]"
          >
            −
          </button>
          <div className="flex min-w-[3.5ch] flex-col items-center">
            <div className="type-display text-xl font-semibold leading-tight text-white md:text-2xl">
              ${stake}
            </div>
            {poolUsd > 0 && (
              <div
                className={`font-mono text-[10px] tabular-nums ${
                  stake > poolUsd * 0.5 ? "text-amber-300/90" : "text-white/40"
                }`}
              >
                pool {usd(poolUsd, 0)}
              </div>
            )}
          </div>
          <button
            type="button"
            aria-label="Increase stake"
            onClick={() => adjustStake(stake < 10 ? 1 : 5)}
            className="pressable flex h-8 w-8 items-center justify-center rounded-md bg-white/[0.07] text-base text-white/80 hover:bg-white/[0.12]"
          >
            +
          </button>
        </div>
      </div>

      {/* Expiration Well */}
      <div className="glass-well hidden items-center justify-between rounded-md px-3.5 py-2.5 md:flex">
        <div>
          <div className="type-micro text-[10px] font-semibold uppercase text-white/45">
            Expiration
          </div>
          <div className="mt-0.5 text-sm font-semibold text-white tabular-nums">
            {market ? `${market.cadence} · ${hhmm(market.endTs)}` : "Waiting…"}
          </div>
        </div>
        <div className="rounded-md bg-white/[0.07] px-2.5 py-1 font-mono text-xs font-semibold text-amber-300 tabular-nums">
          {market && now > 0 ? countdown(market.endTs - now) : "—"}
        </div>
      </div>

      {/* Profit Hero Readout (IQ Option +83% / +$83) */}
      <div className="flex flex-wrap items-baseline justify-center gap-x-2 text-center md:flex-col md:flex-nowrap md:items-center md:py-1">
        <span className="type-micro text-[10px] font-semibold uppercase text-white/45">
          {hoveredSide === "up"
            ? "Long Profit"
            : hoveredSide === "down"
              ? "Short Profit"
              : "Est. Profit"}
        </span>
        <div
          className={`type-display text-xl font-semibold md:mt-1 md:text-4xl ${
            previewRoi != null && previewRoi >= 0
              ? "text-emerald-400"
              : "text-white/40"
          }`}
        >
          {previewRoi != null
            ? `${previewRoi >= 0 ? "+" : ""}${previewRoi}%`
            : "—"}
        </div>
        <div className="font-mono text-xs font-medium text-emerald-300/85 tabular-nums md:mt-0.5">
          {previewProfit != null
            ? `${previewProfit >= 0 ? "+" : ""}${usd(previewProfit)}`
            : "0DTE · No liquidation"}
        </div>

        {/* Minimal Model Edge Pill */}
        {edge != null && Math.abs(edge) >= 0.02 && (
          <div
            className={`rounded-md px-2 py-0.5 font-mono text-[10.5px] md:mt-2 md:px-2.5 font-medium tabular-nums ${
              edge > 0
                ? "bg-emerald-400/12 text-emerald-300 border border-emerald-400/20"
                : "bg-rose-400/12 text-rose-300 border border-rose-400/20"
            }`}
          >
            Edge +{Math.round(Math.abs(edge) * 100)}%{" "}
            {edge > 0 ? "LONG" : "SHORT"}
          </div>
        )}
      </div>

      {/* Trade details for the previewed side: quiet rows, one accent when the pool is thin */}
      {buysOpen && impact && exitNow != null && roundTrip != null && (
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 px-1 font-mono text-[10.5px] tabular-nums">
          <dt className="text-white/40">Price impact</dt>
          <dd className="text-right text-white/75">
            {cents(impact.before)} → {cents(impact.after)}{" "}
            <span className={heavy ? "text-amber-300" : "text-white/40"}>
              +{Math.round(move * 100)}¢
            </span>
          </dd>
          <dt className="text-white/40">Avg fill</dt>
          <dd className="text-right text-white/75">
            {(impact.avgFill * 100).toFixed(1)}¢
          </dd>
          <dt className="text-white/40">Sell right away</dt>
          <dd className="text-right text-white/75">
            {usd(exitNow)}{" "}
            <span className={roundTrip <= -0.1 ? "text-amber-300" : "text-white/40"}>
              {fmtPct(roundTrip)}
            </span>
          </dd>
          {heavy && (
            <dd className="col-span-2 mt-1 flex items-center justify-between gap-2 border-l-2 border-amber-400/70 pl-2 font-sans text-[11px] text-white/60">
              <span>Big for this pool. Smaller stakes fill nearer {cents(impact.before)}.</span>
              {suggested != null && suggested < stake && (
                <button
                  type="button"
                  onClick={() => setStake(suggested)}
                  className="pressable shrink-0 rounded-md bg-white/[0.08] px-2 py-1 font-mono text-[10.5px] font-semibold text-white hover:bg-white/[0.14]"
                >
                  Use ${suggested}
                </button>
              )}
            </dd>
          )}
        </dl>
      )}
      {live && !buysOpen && (
        <div className="px-1 text-center text-[11px] text-white/45">
          Buying closed for the last {buyWindow < 60 ? `${buyWindow}s` : `${buyWindow / 60} min`}
          {marks.length > 0 ? " · you can still cash out" : ""}
        </div>
      )}

      {/* Primary Trade Buttons: LONG (UP) & SHORT (DOWN) */}
      <div className="grid grid-cols-2 gap-2 md:flex md:flex-col md:gap-2.5">
        <button
          type="button"
          disabled={
            !ready || !buysOpen || !!busy || !quotes?.up || insufficientBalance
          }
          onMouseEnter={() => setHoveredSide("up")}
          onMouseLeave={() => setHoveredSide(null)}
          onClick={() => buy("up")}
          className="pressable btn-long flex w-full items-center justify-between rounded-md px-3 py-3 text-left disabled:opacity-40 md:px-4 md:py-3.5"
        >
          <div className="flex items-center gap-2.5">
            <svg
              viewBox="0 0 20 20"
              fill="none"
              className="h-5 w-5 shrink-0"
              aria-hidden
            >
              <path
                d="M4 14L14 4M14 4H7M14 4V11"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <div>
              <div className="text-sm font-bold tracking-tight">
                {busy === "up" ? "Sending…" : "LONG"}
              </div>
              <div className="font-mono text-[11px] font-semibold opacity-75 tabular-nums">
                {Math.round(up * 100)}¢
              </div>
            </div>
          </div>
          <div className="text-right font-mono text-xs font-bold tabular-nums">
            {upPayout != null ? usd(upPayout) : "—"}
          </div>
        </button>

        <button
          type="button"
          disabled={
            !ready || !buysOpen || !!busy || !quotes?.down || insufficientBalance
          }
          onMouseEnter={() => setHoveredSide("down")}
          onMouseLeave={() => setHoveredSide(null)}
          onClick={() => buy("down")}
          className="pressable btn-short flex w-full items-center justify-between rounded-md px-3 py-3 text-left disabled:opacity-40 md:px-4 md:py-3.5"
        >
          <div className="flex items-center gap-2.5">
            <svg
              viewBox="0 0 20 20"
              fill="none"
              className="h-5 w-5 shrink-0"
              aria-hidden
            >
              <path
                d="M4 6L14 16M14 16H7M14 16V9"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <div>
              <div className="text-sm font-bold tracking-tight">
                {busy === "down" ? "Sending…" : "SHORT"}
              </div>
              <div className="font-mono text-[11px] font-semibold opacity-75 tabular-nums">
                {Math.round((1 - up) * 100)}¢
              </div>
            </div>
          </div>
          <div className="text-right font-mono text-xs font-bold tabular-nums">
            {downPayout != null ? usd(downPayout) : "—"}
          </div>
        </button>
      </div>

      {insufficientBalance && (
        <div className="text-center text-[11px] text-amber-300">
          Insufficient balance ({usd(usdcBalance ?? 0)})
        </div>
      )}

      {/* Open position: live P&L and one-tap cash out */}
      {marks.length > 0 && (
        <section
          aria-label="Open position"
          className="glass-well flex flex-col rounded-md text-xs"
        >
          <header className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-2.5 py-1.5 md:px-3 md:py-2">
            <span className="type-micro shrink-0 whitespace-nowrap text-[10px] font-semibold uppercase text-white/45">
              Your position
            </span>
            {!live ? (
              <span className="font-mono text-[10px] text-white/35">
                round closed
              </span>
            ) : marks.some((m) => m.basis == null) ? (
              <span className="font-mono text-[10px] text-white/35">
                syncing cost…
              </span>
            ) : marks.length > 1 && totalPnl != null && totalPct != null ? (
              <span
                className={`whitespace-nowrap font-mono text-[11px] font-semibold tabular-nums ${
                  totalPnl >= 0 ? "text-emerald-400" : "text-rose-400"
                }`}
              >
                {fmtSignedUsd(totalPnl)} · {fmtPct(totalPct)}
              </span>
            ) : null}
          </header>
          {marks.map((m) => {
            const isUp = m.side === "up";
            const tone =
              m.pnl == null
                ? "text-white/60"
                : m.pnl >= 0
                  ? "text-emerald-400"
                  : "text-rose-400";
            return (
              <div
                key={m.side}
                className="grid grid-cols-[1fr_auto] items-center gap-2 px-2.5 py-2 md:flex md:flex-col md:px-3 md:py-2.5 [&+&]:border-t [&+&]:border-white/[0.06]"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <div className="flex items-baseline gap-2">
                    <span
                      className={`rounded-sm px-1.5 py-px text-[10px] font-bold ${
                        isUp
                          ? "bg-emerald-500/15 text-emerald-300"
                          : "bg-rose-500/15 text-rose-300"
                      }`}
                    >
                      {isUp ? "LONG" : "SHORT"}
                    </span>
                    <span className="font-mono text-[11px] text-white/55 tabular-nums">
                      {m.tokens.toFixed(2)} sh
                    </span>
                  </div>
                  <span
                    className={`font-mono text-base font-semibold leading-none tabular-nums md:text-lg ${tone}`}
                  >
                    {m.pct != null ? fmtPct(m.pct) : "—"}
                  </span>
                </div>
                <div className="hidden grid-cols-3 gap-1 font-mono text-[10.5px] tabular-nums md:grid">
                  <div>
                    <div className="text-white/35">Cost</div>
                    <div className="text-white/80">
                      {m.basis != null ? usd(m.basis) : "—"}
                    </div>
                  </div>
                  <div>
                    <div className="text-white/35">Value</div>
                    <div className="text-white/80">
                      {m.value != null ? usd(m.value) : "—"}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-white/35">
                      If {isUp ? "UP" : "DOWN"}
                    </div>
                    <div className="text-white/80">{usd(m.tokens)}</div>
                  </div>
                </div>
                {live ? (
                  <button
                    type="button"
                    disabled={!!busy || m.value == null}
                    onClick={() => cashOut(m.side)}
                    className={`pressable flex items-center justify-between gap-2 rounded-md px-3 py-2 font-semibold disabled:opacity-40 md:w-full ${
                      marks.length === 1
                        ? "bg-white text-black hover:bg-white/90"
                        : "border border-white/10 bg-white/[0.06] text-white hover:bg-white/[0.11]"
                    }`}
                  >
                    <span>
                      {busy === `sell-${m.side}` ? "Selling…" : "Cash out"}
                    </span>
                    <span className="font-mono tabular-nums">
                      {m.value != null ? usd(m.value) : "—"}
                    </span>
                  </button>
                ) : (
                  <div className="text-[10.5px] text-white/40">
                    Round closed · claim in Portfolio once settled
                  </div>
                )}
              </div>
            );
          })}
          {live && marks.length > 1 && (
            <div className="border-t border-white/[0.06] p-2">
              <button
                type="button"
                disabled={!!busy || marks.some((m) => m.value == null)}
                onClick={cashOutAll}
                className="pressable w-full rounded-md bg-white px-3 py-2 text-xs font-semibold text-black hover:bg-white/90 disabled:opacity-40"
              >
                {busy === "sell-all"
                  ? "Selling…"
                  : `Cash out all ${usd(marks.reduce((s, m) => s + (m.value ?? 0), 0))}`}
              </button>
            </div>
          )}
        </section>
      )}

      {/* Quiet footer caption */}
      <div className="mt-auto hidden items-center justify-between pt-1 font-mono text-[10px] text-white/35 md:flex">
        <span>pm-AMM · 2% fee</span>
        <span>Pyth Oracle</span>
      </div>
    </aside>
  );
}
