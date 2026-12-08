import { Connection } from "@solana/web3.js";
import {
  PYTH_HERMES_BASE,
  PYTH_SOL_USD,
  PYTH_SOL_USD_FEED_ID,
  estimateAnnualizedVol,
  readPythHistoricalSolUsd,
  readPythSolUsd,
  type PricePoint,
  type PythPrice,
} from "@/lib/pulse";

export const dynamic = "force-dynamic";

export interface OhlcCandle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

const connByUrl = new Map<string, Connection>();
function getMainnetConns(): Connection[] {
  const urls = [
    process.env.PYTH_RPC,
    "https://solana-rpc.publicnode.com",
    "https://api.mainnet-beta.solana.com",
  ].filter((u, i, a): u is string => Boolean(u) && a.indexOf(u) === i);
  return urls.map((url) => {
    let c = connByUrl.get(url);
    if (!c) {
      c = new Connection(url, { commitment: "confirmed", disableRetryOnRateLimit: true });
      connByUrl.set(url, c);
    }
    return c;
  });
}

let latestCache: { at: number; price: PythPrice } | null = null;
let candleCache: { at: number; candles: OhlcCandle[] } | null = null;
const liveBuffer: PricePoint[] = [];

async function fetchPythFromChain(): Promise<PythPrice> {
  let lastErr: unknown = new Error("No Solana mainnet RPC configured");
  for (const conn of getMainnetConns()) {
    try {
      return await readPythSolUsd(conn);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

async function fetchHermesLatest(): Promise<PythPrice> {
  const url = `${PYTH_HERMES_BASE}/v2/updates/price/latest?ids[]=${PYTH_SOL_USD_FEED_ID}&parsed=true`;
  const headers: Record<string, string> = { accept: "application/json" };
  if (process.env.PYTH_API_KEY) {
    headers.authorization = `Bearer ${process.env.PYTH_API_KEY}`;
  }
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`Hermes ${res.status}`);
  const body = (await res.json()) as {
    parsed?: Array<{
      price?: { price: string; conf: string; expo: number; publish_time: number };
    }>;
  };
  const p = body.parsed?.[0]?.price;
  if (!p) throw new Error("Hermes missing price");
  const scale = 10 ** p.expo;
  return {
    price: Number(p.price) * scale,
    conf: Number(p.conf) * scale,
    publishTime: Number(p.publish_time),
  };
}

async function fetchSeedCandles(anchorTs: number): Promise<OhlcCandle[]> {
  if (candleCache && Date.now() - candleCache.at < 90_000 && candleCache.candles.length >= 6) {
    return candleCache.candles;
  }

  // 1. Try Pyth Benchmarks 1m OHLC candles
  try {
    const from = anchorTs - 65 * 60;
    const url = `https://benchmarks.pyth.network/v1/shims/tradingview/history?symbol=Crypto.SOL/USD&resolution=1&from=${from}&to=${anchorTs}`;
    const res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(4_000),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        s?: string;
        t?: number[];
        o?: number[];
        h?: number[];
        l?: number[];
        c?: number[];
      };
      if (data.s === "ok" && Array.isArray(data.t) && Array.isArray(data.c) && data.t.length >= 6) {
        const out: OhlcCandle[] = [];
        for (let i = 0; i < data.t.length; i++) {
          const t = Number(data.t[i]);
          const c = Number(data.c[i]);
          const o = Number(data.o?.[i] ?? c);
          const h = Number(data.h?.[i] ?? Math.max(o, c));
          const l = Number(data.l?.[i] ?? Math.min(o, c));
          if (Number.isFinite(t) && Number.isFinite(c) && c > 0) {
            out.push({ t, o, h, l, c });
          }
        }
        if (out.length >= 6) {
          candleCache = { at: Date.now(), candles: out };
          return out;
        }
      }
    }
  } catch {
    // Fall through
  }

  // 2. Fallback: sample Pyth Hermes historical timestamps only if PYTH_API_KEY is configured
  if (process.env.PYTH_API_KEY) {
    try {
      const step = 4 * 60;
      const targets: number[] = [];
      for (let t = anchorTs - 60 * 60; t < anchorTs; t += step) {
        targets.push(t);
      }
      const settled = await Promise.allSettled(
        targets.map((t) => readPythHistoricalSolUsd(t, PYTH_HERMES_BASE)),
      );
      const pts: PricePoint[] = [];
      for (const r of settled) {
        if (r.status === "fulfilled" && r.value.price > 0) {
          pts.push({ t: r.value.publishTime, p: r.value.price });
        }
      }
      pts.sort((a, b) => a.t - b.t);
      if (pts.length >= 4) {
        const out: OhlcCandle[] = pts.map((pt, i) => {
          const o = i > 0 ? pts[i - 1].p : pt.p;
          const c = pt.p;
          return { t: pt.t, o, h: Math.max(o, c), l: Math.min(o, c), c };
        });
        candleCache = { at: Date.now(), candles: out };
        return out;
      }
    } catch {
      // Keep existing cache
    }
  }

  return candleCache?.candles ?? [];
}

function buildCandles(seed: OhlcCandle[], live: PricePoint[], anchorTs: number): OhlcCandle[] {
  const bucketSecs = seed.length >= 6 ? 60 : 15;
  const map = new Map<number, OhlcCandle>();
  for (const c of seed) {
    map.set(Math.floor(c.t / bucketSecs) * bucketSecs, { ...c });
  }
  for (const pt of live) {
    const b = Math.floor(pt.t / bucketSecs) * bucketSecs;
    const cur = map.get(b);
    if (!cur) {
      map.set(b, { t: b, o: pt.p, h: pt.p, l: pt.p, c: pt.p });
    } else {
      cur.h = Math.max(cur.h, pt.p);
      cur.l = Math.min(cur.l, pt.p);
      cur.c = pt.p;
    }
  }
  const cutoff = anchorTs - 70 * 60;
  return Array.from(map.values())
    .filter((c) => c.t >= cutoff)
    .sort((a, b) => a.t - b.t)
    .slice(-120);
}

function mergeHistory(seed: OhlcCandle[], live: PricePoint[], anchorTs: number): PricePoint[] {
  const byTime = new Map<number, number>();
  for (const c of seed) byTime.set(c.t, c.c);
  for (const pt of live) byTime.set(pt.t, pt.p);
  const cutoff = anchorTs - 70 * 60;
  return Array.from(byTime.entries())
    .filter(([t]) => t >= cutoff)
    .sort((a, b) => a[0] - b[0])
    .slice(-300)
    .map(([t, p]) => ({ t, p }));
}

export async function GET() {
  try {
    if (!latestCache || Date.now() - latestCache.at > 2_000) {
      let price: PythPrice;
      try {
        price = await fetchPythFromChain();
      } catch (chainErr) {
        if (process.env.PYTH_API_KEY) {
          price = await fetchHermesLatest();
        } else {
          throw chainErr;
        }
      }
      latestCache = { at: Date.now(), price };
      const last = liveBuffer[liveBuffer.length - 1];
      if (!last || last.t !== price.publishTime) {
        liveBuffer.push({ t: price.publishTime, p: price.price });
        if (liveBuffer.length > 360) liveBuffer.shift();
      }
    }

    const anchorTs = latestCache.price.publishTime;
    const seed = await fetchSeedCandles(anchorTs);
    const history = mergeHistory(seed, liveBuffer, anchorTs);
    const candles = buildCandles(seed, liveBuffer, anchorTs);
    const annualizedVol = estimateAnnualizedVol(history);

    return Response.json({
      ...latestCache.price,
      account: PYTH_SOL_USD.toBase58(),
      history,
      candles,
      annualizedVol,
    });
  } catch (e) {
    if (latestCache) {
      return Response.json({
        ...latestCache.price,
        account: PYTH_SOL_USD.toBase58(),
        history: liveBuffer,
        candles: [],
        annualizedVol: estimateAnnualizedVol(liveBuffer),
      });
    }
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
