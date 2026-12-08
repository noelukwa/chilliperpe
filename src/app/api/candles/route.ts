import type { OhlcCandle } from "@/app/api/price/route";

export const dynamic = "force-dynamic";

/**
 * Real 1-minute SOL/USD OHLC for the chart. Exchanges are tried in order; the
 * first one that answers wins. Settlement never uses these — it uses Pyth.
 */
type Source = { name: string; fetch: () => Promise<OhlcCandle[]> };

const TIMEOUT = 5_000;

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "solana-pulse/0.1" },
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

export async function GET() {
  if (cache && Date.now() - cache.at < 5_000) {
    return Response.json({ source: cache.source, candles: cache.candles });
  }
  const errors: string[] = [];
  for (const s of SOURCES) {
    try {
      const candles = (await s.fetch())
        .filter((c) => Number.isFinite(c.t) && c.c > 0 && c.h >= c.l)
        .sort((a, b) => a.t - b.t)
        .slice(-300);
      if (candles.length < 10) throw new Error(`${s.name}: only ${candles.length} candles`);
      cache = { at: Date.now(), source: s.name, candles };
      return Response.json({ source: s.name, candles });
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (cache) return Response.json({ source: cache.source, candles: cache.candles, stale: true });
  return Response.json({ error: errors.join("; "), candles: [] }, { status: 502 });
}
