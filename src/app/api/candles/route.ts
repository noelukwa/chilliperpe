import type { OhlcCandle } from "@/app/api/price/route";

export const dynamic = "force-dynamic";

/**
 * Real 1-minute SOL/USD OHLC for the chart, from the freshest exchange that answers. Settlement never uses these — it uses Pyth.
 */
type Source = { name: string; fetch: () => Promise<OhlcCandle[]> };

const TIMEOUT = 5_000;

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "chilliperpe/0.1" },
    signal: AbortSignal.timeout(TIMEOUT),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`${new URL(url).host} ${res.status}`);
  return res.json();
}

const SOURCES: Source[] = [
  {
    name: "Coinbase",
    fetch: async () => {
      // [time, low, high, open, close, volume], newest first, up to 300 rows
      const rows = (await getJson(
        "https://api.exchange.coinbase.com/products/SOL-USD/candles?granularity=60",
      )) as number[][];
      return rows.map(([t, l, h, o, c]) => ({ t, o, h, l, c })).reverse();
    },
  },
  {
    name: "Kraken",
    fetch: async () => {
      const body = (await getJson("https://api.kraken.com/0/public/OHLC?pair=SOLUSD&interval=1")) as {
        error?: string[];
        result?: Record<string, unknown>;
      };
      if (body.error?.length) throw new Error(body.error.join(","));
      const key = Object.keys(body.result ?? {}).find((k) => k !== "last");
      const rows = (key ? body.result![key] : []) as (string | number)[][];
      return rows.map(([t, o, h, l, c]) => ({
        t: Number(t),
        o: Number(o),
        h: Number(h),
        l: Number(l),
        c: Number(c),
      }));
    },
  },
  {
    name: "Binance",
    fetch: async () => {
      const rows = (await getJson(
        "https://data-api.binance.vision/api/v3/klines?symbol=SOLUSDT&interval=1m&limit=300",
      )) as (string | number)[][];
      return rows.map(([t, o, h, l, c]) => ({
        t: Math.floor(Number(t) / 1000),
        o: Number(o),
        h: Number(h),
        l: Number(l),
        c: Number(c),
      }));
    },
  },
];

let cache: { at: number; source: string; candles: OhlcCandle[] } | null = null;

/** A source whose newest candle is at most this old is considered live. */
const FRESH_SECS = 120;

export async function GET() {
  if (cache && Date.now() - cache.at < 5_000) {
    return Response.json({ source: cache.source, candles: cache.candles });
  }
  // Ask every exchange at once and use the freshest. Coinbase's candle endpoint can lag
  // several minutes, which left a gap before the forming candle on the chart.
  const results = await Promise.allSettled(
    SOURCES.map(async (s) => {
      const candles = (await s.fetch())
        .filter((c) => Number.isFinite(c.t) && c.c > 0 && c.h >= c.l)
        .sort((a, b) => a.t - b.t)
        .slice(-300);
      if (candles.length < 10) throw new Error(`${s.name}: only ${candles.length} candles`);
      return { source: s.name, candles };
    }),
  );
  const now = Date.now() / 1000;
  const ok = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  const age = (x: { candles: OhlcCandle[] }) => now - x.candles[x.candles.length - 1].t;
  // First fresh source in SOURCES order; if none is fresh, the least stale.
  const best = ok.find((x) => age(x) <= FRESH_SECS) ?? ok.sort((a, b) => age(a) - age(b))[0];
  if (best) {
    cache = { at: Date.now(), ...best };
    return Response.json(best);
  }
  const errors = results.flatMap((r) =>
    r.status === "rejected" ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : [],
  );
  if (cache) return Response.json({ source: cache.source, candles: cache.candles, stale: true });
  return Response.json({ error: errors.join("; "), candles: [] }, { status: 502 });
}
