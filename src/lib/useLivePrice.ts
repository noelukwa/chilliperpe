"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import type { PythPrice } from "./pulse";

/** A live price tick, already anchored to Pyth. `t` is the trade time in ms. */
export interface LiveTick {
  t: number;
  p: number;
}

/** Push-style access to every tick, for code that animates outside React (the chart). */
export interface LiveFeed {
  subscribe(cb: (t: LiveTick) => void): () => void;
  last(): LiveTick | null;
}

const STALE_MS = 15_000;

/**
 * Continuous SOL/USD for display. Exchange trades stream in over SSE (/api/price/stream) and
 * are multiplied by `rebase`, the ratio of Pyth to the exchange at Pyth's last publish, so the
 * number shown follows Pyth (the settlement price) between its ~30 s on-chain updates instead
 * of freezing and jumping.
 *
 * `price` is React state, refreshed at most twice a second for odds and labels; `feed` hands
 * every tick to subscribers with no re-render. Without a fresh tick, `price` is null and
 * callers fall back to Pyth.
 */
export function useLivePrice(pyth: PythPrice | null) {
  const subs = useRef(new Set<(t: LiveTick) => void>());
  const raw = useRef<{ t: number; p: number }[]>([]);
  const lastRecv = useRef(0);
  const k = useRef(1);
  const [rebase, setRebase] = useState(1);
  const [price, setPrice] = useState<number | null>(null);

  const feed = useMemo<LiveFeed>(
    () => ({
      subscribe(cb) {
        subs.current.add(cb);
        return () => {
          subs.current.delete(cb);
        };
      },
      last() {
        const r = raw.current[raw.current.length - 1];
        if (!r || Date.now() - lastRecv.current > STALE_MS) return null;
        return { t: r.t, p: r.p * k.current };
      },
    }),
    [],
  );

  useEffect(() => {
    // EventSource reconnects on its own (the server sets retry: 2000)
    const es = new EventSource("/api/price/stream");    let lastSet = 0;
    es.onmessage = (e) => {
      let r: { t: number; p: number };
      try {
        r = JSON.parse(e.data as string) as { t: number; p: number };
      } catch {
        return;
      }
      if (!(r.p > 0) || !Number.isFinite(r.t)) return;
      lastRecv.current = Date.now();
      raw.current.push(r);
      if (raw.current.length > 900) raw.current.splice(0, raw.current.length - 900);
      const tick = { t: r.t, p: r.p * k.current };
      subs.current.forEach((cb) => cb(tick));
      if (lastRecv.current - lastSet >= 500) {
        lastSet = lastRecv.current;
        setPrice(tick.p);
      }
    };
    const stale = setInterval(() => {
      if (Date.now() - lastRecv.current > STALE_MS) setPrice(null);
    }, 2_000);
    return () => {
      es.close();
      clearInterval(stale);
    };
  }, []);

  // Re-anchor to Pyth each time it publishes: compare with the exchange trade nearest that moment
  const publishTime = pyth?.publishTime;
  const pythPrice = pyth?.price;
  useEffect(() => {
    if (publishTime == null || pythPrice == null) return;
    const at = publishTime * 1000;
    let best: { t: number; p: number } | null = null;
    for (const r of raw.current)
      if (!best || Math.abs(r.t - at) < Math.abs(best.t - at)) best = r;
    // No trade near the publish yet (just loaded): anchor on the latest trade instead
    if (!best || Math.abs(best.t - at) > 5_000) best = raw.current[raw.current.length - 1] ?? null;
    if (!best) return;
    const next = pythPrice / best.p;
    if (Math.abs(next - 1) > 0.01) return; // a bad print, keep the last anchor
    k.current = next;
    setRebase(next);
  }, [publishTime, pythPrice]);

  // Anchor as soon as the first trades arrive, without waiting for the next Pyth publish
  useEffect(() => {
    if (price == null || rebase !== 1 || pythPrice == null) return;
    const last = raw.current[raw.current.length - 1];
    if (!last) return;
    const next = pythPrice / last.p;
    if (Math.abs(next - 1) > 0.01) return;
    k.current = next;
    setRebase(next);
  }, [price, rebase, pythPrice]);

  return { price, rebase, feed };
}
