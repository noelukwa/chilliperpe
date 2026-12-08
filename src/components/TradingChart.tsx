"use client";
import { useEffect, useRef, useState } from "react";
import {
  AreaSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type AutoscaleInfo,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";
import type { OhlcCandle } from "@/app/api/price/route";
import { entryPrices, fmtPct, type SideMark } from "@/lib/pnl";
import type { LiveFeed } from "@/lib/useLivePrice";

interface TradingChartProps {
  candles: OhlcCandle[];
  candleSource: string | null;
  livePrice: number | null;
  /** Every live tick, drawn frame by frame without re-rendering React. */
  feed: LiveFeed;
  /** Pyth / exchange ratio: candles are exchange quotes, scaled onto Pyth. */
  rebase: number;
  strike: number | null;
  startTs: number | null;
  endTs: number | null;
  now: number;
  upProb: number; // 0..1 pm-AMM probability
  fairProb: number | null;
  poolUsd: number;
  annualizedVol: number;
  cadence: string | null;
  /** The wallet's held sides of this round: entry markers + an entry line with live P&L. */
  positions: SideMark[];
}

const UP = "#34d399";
const DOWN = "#fb7185";
const fmtPrice = (n: number) => n.toFixed(n >= 100 ? 2 : 3);
const hhmm = (ts: number) => new Date(ts * 1000).toISOString().slice(11, 16);
const hhmmss = (ts: number) => new Date(ts * 1000).toISOString().slice(11, 19);
const ts = (t: number) => t as UTCTimestamp;

function countdown(secs: number) {
  if (secs <= 0) return "00:00";
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function TradingChart({
  candles,
  candleSource,
  livePrice,
  feed,
  rebase,
  strike,
  startTs,
  endTs,
  now,
  upProb,
  fairProb,
  poolUsd,
  annualizedVol,
  cadence,
  positions,
}: TradingChartProps) {
  const [mode, setMode] = useState<"candles" | "line">("candles");
  const hostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const areaRef = useRef<ISeriesApi<"Area"> | null>(null);
  const spacerRef = useRef<ISeriesApi<"Line"> | null>(null);
  const fittedFor = useRef<string | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time>[]>([]);
  /** Rebased 1m close by minute, to place entries at the SOL price they were made at. */
  const closeAt = useRef(new Map<number, number>());
  /** Prices the vertical scale must include (target, entries): price lines alone do not. */
  const keepInView = useRef<{ strike: number | null; entries: number[] }>({
    strike: null,
    entries: [],
  });
  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const livePriceRef = useRef(livePrice);
  livePriceRef.current = livePrice;
  const redrawRef = useRef<() => void>(() => {});
  const strikeRef = useRef(strike);
  strikeRef.current = strike;
  /** The forming candle (already rebased), moved by live ticks between candle refreshes. */
  const lastBar = useRef<OhlcCandle | null>(null);
  /** The live price line on each series (created once, moved every frame). */
  const liveLines = useRef<IPriceLine[]>([]);
  const priceEl = useRef<HTMLSpanElement | null>(null);
  const diffEl = useRef<HTMLSpanElement | null>(null);
  // Pixel x of the round's open / close on the time axis (null when off-screen)
  const [xs, setXs] = useState<{ open: number | null; close: number | null }>({
    open: null,
    close: null,
  });

  // Create the chart once
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const chart = createChart(host, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: "rgba(255,255,255,0.45)",
        fontFamily: "ui-monospace, SF Mono, monospace",
        fontSize: 11,
        attributionLogo: false,
      },
      grid: {
        vertLines: { color: "rgba(255,255,255,0.035)" },
        horzLines: { color: "rgba(255,255,255,0.05)" },
      },
      rightPriceScale: {
        borderVisible: false,
        scaleMargins: { top: 0.14, bottom: 0.08 },
      },
      timeScale: {
        borderVisible: false,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 4,
        barSpacing: 8,
        minBarSpacing: 2,
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: "rgba(255,255,255,0.25)",
          labelBackgroundColor: "#1e2433",
        },
        horzLine: {
          color: "rgba(255,255,255,0.25)",
          labelBackgroundColor: "#1e2433",
        },
      },
      localization: { priceFormatter: (p: number) => fmtPrice(p) },
    });

    const candle = chart.addSeries(CandlestickSeries, {
      upColor: UP,
      downColor: DOWN,
      wickUpColor: UP,
      wickDownColor: DOWN,
      borderVisible: false,
      lastValueVisible: false,
      priceLineVisible: false,
      priceFormat: { type: "price", precision: 3, minMove: 0.001 },
      autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => {
        const info = base();
        if (!info?.priceRange) return info;
        const { strike: k, entries } = keepInView.current;
        const extra = [...(k != null ? [k] : []), ...entries];
        if (extra.length === 0) return info;
        return {
          ...info,
          priceRange: {
            minValue: Math.min(info.priceRange.minValue, ...extra),
            maxValue: Math.max(info.priceRange.maxValue, ...extra),
          },
        };
      },
    });
    const area = chart.addSeries(AreaSeries, {
      lineColor: "#38bdf8",
      topColor: "rgba(56,189,248,0.22)",
      bottomColor: "rgba(56,189,248,0)",
      lineWidth: 2,
      lastValueVisible: false,
      priceLineVisible: false,
      visible: false,
      priceFormat: { type: "price", precision: 3, minMove: 0.001 },
      autoscaleInfoProvider: (base: () => AutoscaleInfo | null) => {
        const info = base();
        if (!info?.priceRange) return info;
        const { strike: k, entries } = keepInView.current;
        const extra = [...(k != null ? [k] : []), ...entries];
        if (extra.length === 0) return info;
        return {
          ...info,
          priceRange: {
            minValue: Math.min(info.priceRange.minValue, ...extra),
            maxValue: Math.max(info.priceRange.maxValue, ...extra),
          },
        };
      },
    });
    // Invisible series holding future whitespace so the time axis reaches the round's close
    const spacer = chart.addSeries(LineSeries, {
      visible: false,
      lastValueVisible: false,
      priceLineVisible: false,
    });

    liveLines.current = [candle, area].map((s) =>
      s.createPriceLine({
        price: 0,
        color: UP,
        lineWidth: 1,
        lineStyle: LineStyle.Dotted,
        lineVisible: false,
        axisLabelVisible: false,
        title: "Live",
      }),
    );
    chartRef.current = chart;
    markersRef.current = [
      createSeriesMarkers(candle, []),
      createSeriesMarkers(area, []),
    ];
    candleRef.current = candle;
    areaRef.current = area;
    spacerRef.current = spacer;
    return () => {
      chart.remove();
      liveLines.current = [];
      lastBar.current = null;
      markersRef.current = [];
      chartRef.current = null;
      candleRef.current = null;
      areaRef.current = null;
      spacerRef.current = null;
    };
  }, []);

  // Candle data + future whitespace up to the round's close
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !candleRef.current || !areaRef.current || !spacerRef.current)
      return;
    if (candles.length === 0) return;
    // Exchange quotes rebased onto Pyth SOL/USD (the settlement price) so candles, the live
    // line and the target share one scale. The factor only moves when Pyth publishes.
    const k = rebase;
    const bars = candles.map((c) => ({
      t: c.t,
      o: c.o * k,
      h: c.h * k,
      l: c.l * k,
      c: c.c * k,
    }));
    // Keep the live-built forming candle if it is newer than the refresh
    const live = lastBar.current;
    const tail = bars[bars.length - 1];
    if (live && live.t === tail.t) {
      tail.h = Math.max(tail.h, live.c);
      tail.l = Math.min(tail.l, live.c);
      tail.c = live.c;
    } else if (live && live.t > tail.t) {
      bars.push({ ...live });
    }
    candleRef.current.setData(
      bars.map((b) => ({
        time: ts(b.t),
        open: b.o,
        high: b.h,
        low: b.l,
        close: b.c,
      })),
    );
    areaRef.current.setData(bars.map((b) => ({ time: ts(b.t), value: b.c })));
    lastBar.current = { ...bars[bars.length - 1] };
    closeAt.current = new Map(bars.map((b) => [b.t, b.c]));

    const last = candles[candles.length - 1].t;
    const horizon = Math.max(endTs ?? 0, last) + 5 * 60;
    const blanks: { time: UTCTimestamp }[] = [];
    for (let t = candles[0].t; t <= horizon; t += 60)
      blanks.push({ time: ts(t) });
    spacerRef.current.setData(blanks);

    // Frame the round once per market: some history before the open, through the close
    const key = `${startTs}-${endTs}`;
    if (endTs && startTs && fittedFor.current !== key) {
      const dur = endTs - startTs;
      const from = Math.max(
        candles[0].t,
        Math.min(startTs, last) - Math.max(dur * 1.5, 30 * 60),
      );
      chart.timeScale().setVisibleRange({
        from: ts(from),
        to: ts(endTs + Math.max(120, dur * 0.1)),
      });
      fittedFor.current = key;
    }
  }, [candles, rebase, startTs, endTs]);

  useEffect(() => {
    candleRef.current?.applyOptions({ visible: mode === "candles" });
    areaRef.current?.applyOptions({ visible: mode === "line" });
  }, [mode]);

  // Target strike line + live Pyth line (the settlement source). Price lines hide with their
  // series, so each is mirrored on the candle and the line series.
  useEffect(() => {
    keepInView.current.strike = strike;
    const series = [candleRef.current, areaRef.current].filter(
      (s) => s != null,
    );
    if (series.length === 0) return;
    const lines: { s: (typeof series)[number]; l: IPriceLine }[] = [];
    for (const s of series) {
      if (strike != null) {
        lines.push({
          s,
          l: s.createPriceLine({
            price: strike,
            color: "rgba(251,191,36,0.9)",
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: "Target",
          }),
        });
      }
    }
    return () => {
      // The chart may already be removed on unmount
      if (!chartRef.current) return;
      lines.forEach(({ s, l }) => s.removePriceLine(l));
    };
  }, [strike]);

  // Live price, drawn every animation frame. Each tick sets a target; the shown price eases
  // toward it (~120 ms time constant), and the forming candle, the area line, the live price
  // line and the headline number are moved in place with series.update() / applyOptions().
  // Nothing here re-renders React or replaces the series data.
  useEffect(() => {
    let target: number | null = null;
    let tickT = 0;
    let shown: number | null = null;
    let prev = performance.now();
    let raf = 0;
    const take = (t: { t: number; p: number }) => {
      target = t.p;
      tickT = t.t;
    };
    const first = feed.last();
    if (first) take(first);
    const off = feed.subscribe(take);

    const draw = (p: number) => {
      const candle = candleRef.current;
      const area = areaRef.current;
      const bar = lastBar.current;
      if (candle && area && bar) {
        const minute = Math.floor((tickT || Date.now()) / 60_000) * 60;
        if (minute > bar.t) {
          lastBar.current = {
            t: minute,
            o: bar.c,
            h: Math.max(bar.c, p),
            l: Math.min(bar.c, p),
            c: p,
          };
        } else {
          bar.h = Math.max(bar.h, p);
          bar.l = Math.min(bar.l, p);
          bar.c = p;
        }
        const b = lastBar.current!;
        candle.update({ time: ts(b.t), open: b.o, high: b.h, low: b.l, close: b.c });
        area.update({ time: ts(b.t), value: b.c });
      }
      const k = strikeRef.current;
      const above = k == null || p >= k;
      for (const l of liveLines.current)
        l.applyOptions({
          price: p,
          color: above ? UP : DOWN,
          lineVisible: true,
          axisLabelVisible: true,
        });
      if (priceEl.current) priceEl.current.textContent = `$${fmtPrice(p)}`;
      if (diffEl.current) {
        diffEl.current.textContent =
          k == null
            ? ""
            : `${above ? "+" : "−"}${Math.abs(p - k).toFixed(3)} vs target`;
        diffEl.current.style.color = above ? "#6ee7b7" : "#fda4af";
      }
    };

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(now - prev, 250);
      prev = now;
      // No live ticks (feed down): follow the polled Pyth price instead
      const goal = target ?? livePriceRef.current;
      if (goal == null || document.hidden) return;
      if (shown == null) shown = goal;
      const gap = goal - shown;
      if (Math.abs(gap) < 0.00005) {
        if (shown === goal && !redraw) return;
        shown = goal;
      } else {
        shown += gap * (1 - Math.exp(-dt / 120));
      }
      redraw = false;
      draw(shown);
    };
    // Redraw once after (re)subscribing and whenever the strike changes
    let redraw = true;
    redrawRef.current = () => {
      redraw = true;
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      off();
    };
  }, [feed]);

  // New target or fresh candle data: repaint the live parts on the next frame
  useEffect(() => {
    redrawRef.current();
  }, [strike, candles, rebase]);

  // The wallet's entries (an arrow at each buy) and one entry line per held side with live P&L.
  // Keyed on a summary so the per-second re-marking only redraws when something visible moves.
  const posKey = positions
    .map(
      (m) =>
        `${m.side}:${m.pct == null ? "-" : (m.pct * 100).toFixed(1)}:${m.buys.map((b) => b.signature).join(",")}`,
    )
    .join("|");
  useEffect(() => {
    const series = [candleRef.current, areaRef.current].filter(
      (s) => s != null,
    );
    if (series.length === 0 || candles.length === 0) return;
    const first = candles[0].t;
    const last = candles[candles.length - 1].t;
    const minute = (t: number) => Math.min(last, Math.floor(t / 60) * 60);

    const markers: SeriesMarker<Time>[] = [];
    const lines: { s: (typeof series)[number]; l: IPriceLine }[] = [];
    const entries: number[] = [];
    const known = entryPrices();
    for (const m of positionsRef.current) {
      const isUp = m.side === "up";
      let w = 0;
      let px = 0;
      for (const b of m.buys) {
        if (b.blockTime < first) continue;
        const t = minute(b.blockTime);
        const at = known[b.signature] ?? closeAt.current.get(t);
        if (at == null) continue;
        w += b.usdc;
        px += b.usdc * at;
        markers.push({
          time: ts(t),
          position: isUp ? "belowBar" : "aboveBar",
          shape: isUp ? "arrowUp" : "arrowDown",
          color: isUp ? UP : DOWN,
          text: `${isUp ? "L" : "S"} $${b.usdc.toFixed(b.usdc >= 10 ? 0 : 2)}`,
        });
      }
      if (w === 0) continue;
      const entry = px / w;
      entries.push(entry);
      const title = `${isUp ? "LONG" : "SHORT"}${m.pct != null ? ` ${fmtPct(m.pct)}` : ""}`;
      for (const s of series) {
        lines.push({
          s,
          l: s.createPriceLine({
            price: entry,
            color: isUp ? UP : DOWN,
            lineWidth: 1,
            lineStyle: LineStyle.Solid,
            axisLabelVisible: true,
            title,
          }),
        });
      }
    }
    keepInView.current.entries = entries;
    markers.sort((a, b) => (a.time as number) - (b.time as number));
    markersRef.current.forEach((p) => p.setMarkers(markers));
    return () => {
      if (!chartRef.current) return;
      lines.forEach(({ s, l }) => s.removePriceLine(l));
      markersRef.current.forEach((p) => p.setMarkers([]));
    };
  }, [posKey, candles]);

  // Keep the open / close markers glued to the time axis
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const update = () => {
      const scale = chart.timeScale();
      // The time axis only has whole-minute ticks; snap round times onto them
      const x = (t: number | null) =>
        t == null ? null : scale.timeToCoordinate(ts(Math.floor(t / 60) * 60));
      setXs({ open: x(startTs), close: x(endTs) });
    };
    update();
    chart.timeScale().subscribeVisibleLogicalRangeChange(update);
    chart.timeScale().subscribeSizeChange(update);
    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(update);
      chart.timeScale().unsubscribeSizeChange(update);
    };
  }, [startTs, endTs, candles]);

  const upPct = Math.round(upProb * 100);
  const secsLeft = endTs && now > 0 ? Math.max(0, endTs - now) : null;

  return (
    <section
      aria-label="SOL/USD chart"
      className="relative flex min-h-[220px] flex-1 flex-col overflow-hidden rounded-lg border border-white/[0.08] bg-[#0a0d14] md:min-h-0"
    >
      {/* Top overlay: live price, distance to target, pool odds */}
      <div className="pointer-events-none absolute inset-x-3 top-3 z-10 flex flex-wrap items-center gap-2">
        <div className="glass-pill flex items-baseline gap-2 rounded-md px-2.5 py-1">
          {/* Text is written by the frame loop above, not by React */}
          <span
            ref={priceEl}
            className="type-display text-lg font-semibold tabular-nums text-white"
          >
            —
          </span>
          <span
            ref={diffEl}
            className="font-mono text-xs font-medium tabular-nums"
          />
        </div>
        <div
          className="glass-pill hidden items-center gap-2 rounded-md px-2.5 py-1.5 font-mono text-[11px] tabular-nums sm:flex"
          title="pm-AMM pool odds for this round"
        >
          <span className="text-emerald-300">UP {upPct}%</span>
          <span className="relative h-1.5 w-16 overflow-hidden rounded-sm bg-rose-400/70">
            <span
              className="absolute inset-y-0 left-0 bg-emerald-400"
              style={{
                width: `${upPct}%`,
                transition: "width 260ms var(--ease-out)",
              }}
            />
          </span>
          <span className="text-rose-300">{100 - upPct}% DOWN</span>
        </div>
      </div>

      {/* Chart canvas + round markers */}
      <div className="relative min-h-0 flex-1">
        <div ref={hostRef} className="absolute inset-0" />

        {xs.open != null && xs.close != null && xs.close > xs.open && (
          <div
            aria-hidden
            className="pointer-events-none absolute bottom-[26px] top-0 bg-amber-300/[0.035]"
            style={{ left: xs.open, width: xs.close - xs.open }}
          />
        )}
        {xs.open != null && (
          <div
            aria-hidden
            className="pointer-events-none absolute bottom-[26px] top-14 border-l border-dashed border-white/20"
            style={{ left: xs.open }}
          >
            <span className="absolute bottom-1 left-1 font-mono text-[10px] text-white/40">
              OPEN
            </span>
          </div>
        )}
        {xs.close != null && (
          <div
            aria-hidden
            className="pointer-events-none absolute bottom-[26px] top-14 w-px bg-orange-400/80"
            style={{ left: xs.close }}
          >
            <span className="absolute right-1.5 top-0 whitespace-nowrap rounded-sm bg-orange-400/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-orange-300">
              {cadence ? `${cadence} ` : ""}CLOSE {endTs ? hhmm(endTs) : ""}
              {secsLeft != null && ` · ${countdown(secsLeft)}`}
            </span>
          </div>
        )}

        {candles.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center text-xs text-white/40">
            Loading SOL/USD candles…
          </div>
        )}
      </div>

      {/* Bottom bar */}
      <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-t border-white/[0.06] bg-white/[0.02] px-3">
        <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-white/[0.05] p-0.5 text-[11px]">
          {(["candles", "line"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              className={`pressable rounded-sm px-2.5 py-0.5 font-medium capitalize ${
                mode === m
                  ? "bg-white text-black"
                  : "text-white/55 hover:text-white"
              }`}
            >
              {m}
            </button>
          ))}
        </div>

        <div className="flex min-w-0 items-center gap-3 overflow-hidden whitespace-nowrap font-mono text-[11px] tabular-nums text-white/50">
          <span
            className="hidden lg:inline"
            title="Candles are display only; rounds settle on Pyth"
          >
            1m {candleSource ?? "…"} · rebased to Pyth
          </span>
          {poolUsd > 0 && (
            <span className="hidden sm:inline">
              Depth ${Math.round(poolUsd)}
            </span>
          )}
          {fairProb != null && (
            <span title="Model probability of UP from Pyth price, time left and volatility">
              Fair {Math.round(fairProb * 100)}%
            </span>
          )}
          <span
            className="hidden md:inline"
            title="Annualized realized volatility"
          >
            σ {Math.round(annualizedVol * 100)}%
          </span>
          {now > 0 && <span className="text-white/75">{hhmmss(now)} UTC</span>}
        </div>
      </div>
    </section>
  );
}
