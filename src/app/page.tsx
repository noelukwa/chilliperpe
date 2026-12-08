"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { ComputeBudgetProgram } from "@solana/web3.js";
import { mapAnchorError, solscanTxUrl } from "@pm-amm/sdk";
import { poolValue } from "@pm-amm/sdk/math";
import { GlassDrawer, type DrawerTab } from "@/components/GlassDrawer";
import { TradeDock } from "@/components/TradeDock";
import { TradingChart } from "@/components/TradingChart";
import { marketState } from "@/lib/pm-amm-helpers";
import { markPositions } from "@/lib/pnl";
import { fairUpProbability } from "@/lib/pulse";
import { useBurnerWallet } from "@/lib/useBurnerWallet";
import { useLivePrice } from "@/lib/useLivePrice";
import {
  getDevnetRpc,
  useCandles,
  useFills,
  usePositions,
  usePulseMarkets,
  usePulseStats,
  useReceipts,
  useSolPrice,
} from "@/lib/usePulse";

/** Hydration-safe clock: starts at 0 during SSR and populates immediately on mount. */
function useNow() {
  const [now, setNow] = useState(0);
  useEffect(() => {
    setNow(Math.floor(Date.now() / 1000));
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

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

export default function Home() {
  const now = useNow();
  const { price, annualizedVol } = useSolPrice();
  // Live ticks move the forming candle, so the exchange candles only need an occasional refresh
  const { candles, source: candleSource } = useCandles(20_000);
  const tape = useLivePrice(price);
  // Continuous price for display and odds; Pyth (polled) when the live feed is down
  const livePrice = tape.price ?? price?.price ?? null;
  const { markets, reload, connection } = usePulseMarkets();
  const { stats, reload: reloadStats } = usePulseStats();
  const browserRpc = useMemo(() => getDevnetRpc(), []);
  const wallet = useBurnerWallet({
    storageKey: "solana-pulse",
    rpc: browserRpc,
  });
  const [tick, setTick] = useState(0);
  const positions = usePositions(connection, wallet.publicKey, markets, tick);
  // Sides sold this session, hidden until the next balance read drops them on its own
  const [closedSides, setClosedSides] = useState<string[]>([]);
  const { book } = useFills(wallet.publicKey?.toBase58() ?? null, tick);

  const [selectedPda, setSelectedPda] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<DrawerTab>(null);
  const [copied, setCopied] = useState(false);
  const [claimingAll, setClaimingAll] = useState(false);
  const [toast, setToast] = useState<{
    kind: "ok" | "err";
    text: string;
    sig?: string;
  } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const notify = (t: { kind: "ok" | "err"; text: string; sig?: string }) => {
    setToast(t);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 6_000);
  };

  const live = useMemo(
    () =>
      (markets ?? []).filter(
        (m) => !m.account.resolved && (now === 0 || now < m.endTs),
      ),
    [markets, now],
  );

  const settled = useMemo(
    () =>
      (markets ?? [])
        .filter((m) => m.account.resolved)
        .sort((a, b) => b.endTs - a.endTs)
        .slice(0, 12),
    [markets],
  );
  const receipts = useReceipts(settled);

  // Active market defaults to shortest-expiry live round, or preserves user selection while live
  const activeMarket = useMemo(() => {
    if (selectedPda) {
      const found = live.find((m) => m.pda.toBase58() === selectedPda);
      if (found) return found;
    }
    return live[0] ?? null;
  }, [live, selectedPda]);

  const activeState = useMemo(
    () =>
      activeMarket
        ? marketState(activeMarket.account, now || activeMarket.startTs)
        : null,
    [activeMarket, now],
  );
  const activePoolUsd =
    activeState && activeState.lEff > 0
      ? poolValue(activeState.price, activeState.lEff) / 1e6
      : 0;
  const activeFair = useMemo(() => {
    if (!activeMarket || !activeState || livePrice == null || now === 0) return null;
    return fairUpProbability(
      livePrice,
      activeMarket.strike,
      activeState.secondsLeft,
      annualizedVol,
    );
  }, [activeMarket, activeState, livePrice, now, annualizedVol]);

  // The wallet's holdings in the shown round, marked to the pool every second
  const activeMarks = useMemo(() => {
    if (!activeMarket) return [];
    const pda = activeMarket.pda.toBase58();
    return markPositions(activeMarket, positions[pda], book[pda], now).filter(
      (m) => !closedSides.includes(`${pda}:${m.side}:${m.raw}`),
    );
  }, [activeMarket, positions, book, now, closedSides]);

  // All claimable winning rounds across full history
  const claimableMarkets = useMemo(() => {
    if (!markets) return [];
    return markets
      .filter((m) => m.account.resolved)
      .map((m) => {
        const pos = positions[m.pda.toBase58()];
        if (!pos) return null;
        const winner = marketState(m.account, now || m.endTs).winner;
        const amount =
          winner === "yes" ? pos.yes : winner === "no" ? pos.no : 0;
        const raw =
          winner === "yes" ? pos.yesRaw : winner === "no" ? pos.noRaw : 0;
        return raw > 100 ? { market: m, amount } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }, [markets, positions, now]);

  const totalClaimable = useMemo(
    () => claimableMarkets.reduce((sum, item) => sum + item.amount, 0),
    [claimableMarkets],
  );

  const openPositionsCount = useMemo(
    () =>
      live.filter((m) => {
        const p = positions[m.pda.toBase58()];
        return p && (p.yesRaw > 100 || p.noRaw > 100);
      }).length,
    [live, positions],
  );

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 15_000);
    return () => clearInterval(id);
  }, []);

  const onTraded = () => {
    wallet.refresh();
    reload();
    reloadStats();
    setTick((t) => t + 1);
  };

  async function claimAllWinnings() {
    if (!wallet.client || !wallet.publicKey || claimableMarkets.length === 0)
      return;
    setClaimingAll(true);
    try {
      const BATCH = 6;
      let lastSig = "";
      for (let i = 0; i < claimableMarkets.length; i += BATCH) {
        const slice = claimableMarkets.slice(i, i + BATCH);
        const claimIxs = await Promise.all(
          slice.map(({ market }) =>
            wallet.client!.ix.claimWinnings({
              signer: wallet.publicKey!,
              market: market.pda,
            }),
          ),
        );
        const cuUnits = Math.min(1_400_000, 220_000 * slice.length);
        lastSig = await wallet.client.sendIxs([
          ComputeBudgetProgram.setComputeUnitLimit({ units: cuUnits }),
          ...claimIxs,
        ]);
      }
      notify({
        kind: "ok",
        text: `Claimed $${totalClaimable.toFixed(2)}`,
        sig: lastSig,
      });
      onTraded();
    } catch (e) {
      const err = mapAnchorError(e);
      notify({
        kind: "err",
        text: err
          ? `${err.name}`
          : e instanceof Error
            ? e.message.split("\n")[0]
            : String(e),
      });
    } finally {
      setClaimingAll(false);
    }
  }

  const usdcBalance = wallet.balances?.usdc ?? null;
  const lowBalance =
    wallet.status === "error" || (usdcBalance != null && usdcBalance < 25);

  const toggleDrawer = (next: DrawerTab) =>
    setDrawer((cur) => (cur === next ? null : next));

  return (
    <div className="flex h-dvh flex-col gap-2 overflow-hidden p-2 md:gap-3 md:p-3">
      {/* Top Liquid Glass Bar */}
      <header className="glass-chrome flex h-12 shrink-0 items-center justify-between gap-2 rounded-lg px-2.5 md:h-14 md:gap-3 md:px-3.5">
        {/* Left: Brand + Active Round Tabs (IQ Option asset strip) */}
        <div className="no-scrollbar flex min-w-0 items-center gap-2 overflow-x-auto md:gap-2.5">
          <div className="flex shrink-0 items-center gap-2 pr-1">
            <span className="relative flex h-2.5 w-2.5">
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400" />
            </span>
            <span className="type-title hidden text-[15px] font-semibold text-white sm:inline">
              chilliperpe
            </span>
          </div>

          <div className="hidden h-5 w-px shrink-0 bg-white/10 sm:block" />

          <div className="flex items-center gap-1">
            {live.length === 0 ? (
              <span className="rounded-md bg-white/[0.05] px-3 py-1.5 text-xs text-white/45">
                {markets === null ? "Loading…" : "Next round soon"}
              </span>
            ) : (
              live.map((m) => {
                const pda = m.pda.toBase58();
                const isActive = activeMarket?.pda.toBase58() === pda;
                return (
                  <button
                    key={pda}
                    type="button"
                    onClick={() => setSelectedPda(pda)}
                    aria-pressed={isActive}
                    title={`SOL above $${m.strike.toFixed(2)} at ${hhmm(m.endTs)} UTC?`}
                    className={`pressable flex shrink-0 items-center gap-2 rounded-md px-2 py-1 text-left sm:px-3 sm:py-1.5 ${
                      isActive
                        ? "bg-white/[0.13] border border-white/20 text-white"
                        : "bg-white/[0.03] border border-transparent text-white/60 hover:bg-white/[0.07] hover:text-white"
                    }`}
                  >
                    <span className="hidden h-5 w-5 items-center justify-center rounded-sm bg-emerald-400 text-[10px] font-bold text-black sm:flex">
                      S
                    </span>
                    <div className="leading-none">
                      <div className="flex items-center gap-1.5 text-xs font-semibold">
                        <span className="hidden sm:inline">SOL/USD</span>
                        <span
                          className={`rounded px-1 py-0.5 font-mono text-[10px] ${
                            m.cadence === "5m"
                              ? "bg-amber-400/20 text-amber-200"
                              : "bg-white/10 text-white/80"
                          }`}
                        >
                          {m.cadence}
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono text-[10px] text-white/50 tabular-nums">
                        ${m.strike.toFixed(2)} · {hhmm(m.endTs)}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Center: IQ Option-style Expiration Countdown */}
        <div className="hidden md:flex shrink-0 items-center gap-2">
          <span className="type-micro text-[10px] font-semibold uppercase text-white/40">
            Expires
          </span>
          <span className="font-mono text-base font-semibold text-white tabular-nums">
            {activeMarket && now > 0
              ? countdown(activeMarket.endTs - now)
              : "—"}
          </span>
        </div>

        {/* Right: Practice Balance + Claim + Wallet */}
        <div className="flex shrink-0 items-center gap-2">
          {claimableMarkets.length > 0 && (
            <button
              type="button"
              disabled={claimingAll}
              onClick={claimAllWinnings}
              className="pressable whitespace-nowrap rounded-md bg-emerald-400 px-2 py-1 font-mono text-xs font-bold sm:px-3 sm:py-1.5 text-black hover:bg-emerald-300 disabled:opacity-50 tabular-nums"
            >
              {claimingAll
                ? "Claiming…"
                : `Claim $${totalClaimable.toFixed(2)}`}
            </button>
          )}

          <div className="text-right leading-tight">
            <div className="font-mono text-sm font-semibold text-amber-300 tabular-nums">
              {wallet.status === "ready" && wallet.balances
                ? `$${wallet.balances.usdc.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                : wallet.status === "error"
                  ? "Error"
                  : "…"}
            </div>
            <div className="type-micro hidden text-[9px] font-semibold uppercase text-white/40 sm:block">
              Practice
            </div>
          </div>

          {lowBalance && (
            <button
              type="button"
              onClick={() => wallet.reset()}
              className="pressable rounded-md border border-emerald-400/35 bg-emerald-400/15 px-2 py-1 text-xs sm:px-3 sm:py-1.5 font-semibold text-emerald-200 hover:bg-emerald-400/25"
            >
              Refill
            </button>
          )}

          {wallet.publicKey && (
            <button
              type="button"
              title="Copy devnet burner secret key"
              onClick={() => {
                const k = wallet.exportKey();
                if (k)
                  navigator.clipboard.writeText(k).then(() => setCopied(true));
                setTimeout(() => setCopied(false), 1500);
              }}
              className="pressable hidden sm:inline-flex rounded-md bg-white/[0.06] px-2.5 py-1.5 font-mono text-[11px] text-white/60 hover:bg-white/[0.11] hover:text-white"
            >
              {copied
                ? "Copied"
                : `${wallet.publicKey.toBase58().slice(0, 4)}…`}
            </button>
          )}
        </div>
      </header>

      {/* Main Trading Desk: Icon Rail + Full-Bleed Chart + Right Liquid Glass Trade Dock */}
      <div className="relative flex min-h-0 flex-1 flex-col gap-2 md:flex-row md:gap-3">
        {/* Left Narrow Liquid Glass Icon Rail */}
        <nav
          aria-label="Workspace panels"
          className="glass-chrome order-last flex shrink-0 items-center justify-around gap-1.5 rounded-lg p-1 md:order-none md:w-[50px] md:flex-col md:justify-start md:p-1.5 md:py-2.5"
        >
          <button
            type="button"
            title="Trading chart"
            onClick={() => setDrawer(null)}
            className={`pressable flex h-9 w-12 items-center justify-center rounded-md md:h-10 md:w-10 ${
              drawer === null
                ? "bg-white/[0.14] text-white"
                : "text-white/50 hover:bg-white/[0.07] hover:text-white"
            }`}
          >
            <svg
              viewBox="0 0 20 20"
              fill="none"
              className="h-[18px] w-[18px]"
              aria-hidden
            >
              <path
                d="M3 14.5L7.5 10L11 12.5L17 5.5"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>

          <button
            type="button"
            title="Portfolio & settlements"
            onClick={() => toggleDrawer("positions")}
            className={`pressable relative flex h-9 w-12 items-center justify-center rounded-md md:h-10 md:w-10 ${
              drawer === "positions"
                ? "bg-white/[0.14] text-white"
                : "text-white/50 hover:bg-white/[0.07] hover:text-white"
            }`}
          >
            <svg
              viewBox="0 0 20 20"
              fill="none"
              className="h-[18px] w-[18px]"
              aria-hidden
            >
              <rect
                x="3"
                y="6"
                width="14"
                height="10.5"
                rx="2.5"
                stroke="currentColor"
                strokeWidth="1.7"
              />
              <path
                d="M7.5 6V4.5C7.5 3.67 8.17 3 9 3H11C11.83 3 12.5 3.67 12.5 4.5V6"
                stroke="currentColor"
                strokeWidth="1.7"
              />
            </svg>
            {(openPositionsCount > 0 || claimableMarkets.length > 0) && (
              <span className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-emerald-400" />
            )}
          </button>

          <button
            type="button"
            title="Live tape & leaderboard"
            onClick={() => toggleDrawer("activity")}
            className={`pressable flex h-9 w-12 items-center justify-center rounded-md md:h-10 md:w-10 ${
              drawer === "activity"
                ? "bg-white/[0.14] text-white"
                : "text-white/50 hover:bg-white/[0.07] hover:text-white"
            }`}
          >
            <svg
              viewBox="0 0 20 20"
              fill="none"
              className="h-[18px] w-[18px]"
              aria-hidden
            >
              <path
                d="M4 15V10M10 15V5M16 15V8"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
              />
            </svg>
          </button>

          <button
            type="button"
            title="Why pm-AMM & protocol info"
            onClick={() => toggleDrawer("protocol")}
            className={`pressable flex h-9 w-12 items-center justify-center rounded-md md:h-10 md:w-10 ${
              drawer === "protocol"
                ? "bg-white/[0.14] text-white"
                : "text-white/50 hover:bg-white/[0.07] hover:text-white"
            }`}
          >
            <svg
              viewBox="0 0 20 20"
              fill="none"
              className="h-[18px] w-[18px]"
              aria-hidden
            >
              <circle
                cx="10"
                cy="10"
                r="7"
                stroke="currentColor"
                strokeWidth="1.7"
              />
              <path
                d="M10 9.2V13.5"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
              <circle cx="10" cy="6.6" r="1" fill="currentColor" />
            </svg>
          </button>
        </nav>

        {/* Center Full-Bleed Live Chart */}
        <TradingChart
          candles={candles}
          candleSource={candleSource}
          livePrice={livePrice}
          feed={tape.feed}
          rebase={tape.rebase}
          strike={activeMarket?.strike ?? null}
          startTs={activeMarket?.startTs ?? null}
          endTs={activeMarket?.endTs ?? null}
          now={now}
          upProb={activeState?.price ?? 0.5}
          fairProb={activeFair}
          poolUsd={activePoolUsd}
          annualizedVol={annualizedVol}
          cadence={activeMarket?.cadence ?? null}
          positions={activeMarks}
        />

        {/* Right Liquid Glass Trade Dock */}
        <TradeDock
          market={activeMarket}
          livePrice={livePrice}
          annualizedVol={annualizedVol}
          poolUsd={activePoolUsd}
          now={now}
          client={wallet.client}
          marks={activeMarks}
          usdcBalance={usdcBalance}
          ready={wallet.status === "ready"}
          onTraded={onTraded}
          onClosed={(m) =>
            activeMarket &&
            setClosedSides((c) => [
              ...c,
              `${activeMarket.pda.toBase58()}:${m.side}:${m.raw}`,
            ])
          }
          onNotify={notify}
        />
      </div>

      {/* Non-blocking Slide-out Liquid Glass Drawer */}
      <GlassDrawer
        tab={drawer}
        onClose={() => setDrawer(null)}
        liveMarkets={live}
        settledMarkets={settled}
        positions={positions}
        receipts={receipts}
        stats={stats}
        myWallet={wallet.publicKey?.toBase58() ?? null}
        now={now}
        client={wallet.client}
        claimableCount={claimableMarkets.length}
        totalClaimable={totalClaimable}
        claimingAll={claimingAll}
        onClaimAll={claimAllWinnings}
        onSelectMarket={setSelectedPda}
        onTraded={onTraded}
        onNotify={notify}
      />

      {/* Interruptible Floating Glass Toast */}
      <div
        role="status"
        aria-live="polite"
        className={`toast-pill glass-pill fixed left-1/2 top-14 z-40 md:top-auto md:bottom-16 flex -translate-x-1/2 items-center gap-2.5 rounded-md px-3.5 py-2 text-xs font-medium ${
          toast
            ? "opacity-100 scale-100 pointer-events-auto"
            : "opacity-0 scale-95 pointer-events-none"
        } ${toast?.kind === "err" ? "text-rose-200 border-rose-400/35" : "text-emerald-200 border-emerald-400/35"}`}
      >
        <span>{toast?.text}</span>
        {toast?.sig && (
          <a
            href={solscanTxUrl(toast.sig, "devnet")}
            target="_blank"
            rel="noreferrer"
            className="underline text-white/85 hover:text-white"
          >
            tx
          </a>
        )}
      </div>
    </div>
  );
}
