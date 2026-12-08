export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Live SOL/USD ticks as Server-Sent Events, for a chart that moves continuously.
 *
 * The on-chain Pyth account only republishes every ~30 s, so between publishes the page
 * would sit still and then jump. This relays exchange trades instead: one upstream
 * connection per server, fanned out to every open page, coalesced to at most 10 updates a
 * second. A websocket trade feed is preferred (Coinbase, then Binance); a 1 s REST ticker
 * from whichever exchange answers covers any time no websocket can connect. The page anchors these ticks to Pyth (the settlement
 * price), so the display tracks Pyth without waiting for it.
 */
export interface Tick {
  /** Trade time, ms since epoch */
  t: number;
  p: number;
}

interface WsSource {
  url: string;
  subscribe?: unknown;
  parse(m: Record<string, unknown>): Tick | null;
}
const WS_SOURCES: WsSource[] = [
  {
    url: "wss://ws-feed.exchange.coinbase.com",
    subscribe: { type: "subscribe", product_ids: ["SOL-USD"], channels: ["ticker"] },
    parse: (m) =>
      m.type === "ticker" && m.price
        ? { t: Date.parse(String(m.time)) || Date.now(), p: Number(m.price) }
        : null,
  },
  {
    url: "wss://data-stream.binance.vision/ws/solusdt@trade",
    parse: (m) => (m.e === "trade" ? { t: Number(m.T) || Date.now(), p: Number(m.p) } : null),
  },
];

interface RestSource {
  url: string;
  parse(m: Record<string, unknown>): Tick | null;
}
const REST_SOURCES: RestSource[] = [
  {
    url: "https://api.exchange.coinbase.com/products/SOL-USD/ticker",
    parse: (m) =>
      m.price ? { t: Date.parse(String(m.time)) || Date.now(), p: Number(m.price) } : null,
  },
  {
    url: "https://data-api.binance.vision/api/v3/ticker/price?symbol=SOLUSDT",
    parse: (m) => (m.price ? { t: Date.now(), p: Number(m.price) } : null),
  },
];
const FAN_OUT_MS = 100;

class Feed {
  private clients = new Set<(t: Tick) => void>();
  last: Tick | null = null;
  private ws: WebSocket | null = null;
  private wsLive = false;
  private retry = 0;
  private wsIdx = 0;
  private restIdx = 0;
  private poller: ReturnType<typeof setInterval> | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private flush: ReturnType<typeof setTimeout> | null = null;

  add(cb: (t: Tick) => void) {
    this.clients.add(cb);
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    this.start();
    return () => {
      this.clients.delete(cb);
      if (this.clients.size === 0 && !this.idle)
        this.idle = setTimeout(() => this.stop(), 30_000);
    };
  }

  private emit(t: Tick) {
    if (!(t.p > 0) || (this.last && t.t < this.last.t)) return;
    this.last = t;
    if (this.flush) return;
    this.flush = setTimeout(() => {
      this.flush = null;
      const latest = this.last;
      if (latest) this.clients.forEach((cb) => cb(latest));
    }, FAN_OUT_MS);
  }

  private start() {
    if (!this.ws && typeof WebSocket !== "undefined") this.connect();
    this.poller ??= setInterval(() => {
      if (!this.wsLive) void this.pollOnce();
    }, 1_000);
  }

  stop() {
    this.idle = null;
    if (this.poller) clearInterval(this.poller);
    this.poller = null;
    const ws = this.ws;
    this.ws = null;
    this.wsLive = false;
    ws?.close();
  }

  private connect() {
    const src = WS_SOURCES[this.wsIdx];
    let ws: WebSocket;
    try {
      ws = new WebSocket(src.url);
    } catch {
      return;
    }
    this.ws = ws;
    let got = false;
    ws.onopen = () => {
      if (src.subscribe) ws.send(JSON.stringify(src.subscribe));
    };
    ws.onmessage = (e) => {
      try {
        const t = src.parse(JSON.parse(String(e.data)) as Record<string, unknown>);
        if (!t) return;
        got = true;
        this.wsLive = true;
        this.retry = 0;
        this.emit(t);
      } catch {}
    };
    // A socket that opens but never sends trades counts as down
    const silent = setTimeout(() => {
      if (!got) ws.close();
    }, 8_000);
    const down = () => {
      clearTimeout(silent);
      if (this.ws !== ws) return; // already handled (error then close), or stopped
      this.ws = null;
      this.wsLive = false;
      if (this.clients.size === 0) return;
      // Try the next exchange; back off once every source has failed in a row
      if (!got) this.wsIdx = (this.wsIdx + 1) % WS_SOURCES.length;
      const wait =
        got || this.wsIdx !== 0 ? 1_000 : Math.min(60_000, 2_000 * 2 ** this.retry++);
      setTimeout(() => {
        if (this.clients.size > 0 && !this.ws) this.connect();
      }, wait);
    };
    ws.onerror = down;
    ws.onclose = down;
  }

  private polling = false;
  private async pollOnce() {
    if (this.polling) return;
    this.polling = true;
    const src = REST_SOURCES[this.restIdx];
    try {
      const res = await fetch(src.url, {
        headers: { accept: "application/json", "user-agent": "solana-pulse/0.1" },
        signal: AbortSignal.timeout(4_000),
        cache: "no-store",
      });
      if (!res.ok) throw new Error(String(res.status));
      const t = src.parse((await res.json()) as Record<string, unknown>);
      if (!t) throw new Error("no price");
      this.emit(t);
    } catch {
      // Next poll asks the next exchange
      this.restIdx = (this.restIdx + 1) % REST_SOURCES.length;
    } finally {
      this.polling = false;
    }
  }
}

// One feed per Node server process (survives dev hot reloads)
const g = globalThis as unknown as { __pulseFeed?: Feed };

const isCloudflareWorkers = () =>
  typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== "undefined";

/**
 * Per-request SSE stream for Cloudflare Workers: Workers forbids sharing I/O
 * handles (WebSockets, fetch streams, timers) across requests via globals.
 */
function workersStream(req: Request) {
  const enc = new TextEncoder();
  let stopped = false;
  let restIdx = 0;

  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      const stop = () => {
        if (stopped) return;
        stopped = true;
        try {
          ctrl.close();
        } catch {}
      };
      req.signal.addEventListener("abort", stop);

      const write = (s: string) => {
        if (stopped) return;
        try {
          ctrl.enqueue(enc.encode(s));
        } catch {
          stop();
        }
      };

      write("retry: 2000\n\n");
      let lastTs = 0;
      const deadline = Date.now() + 45_000;

      while (!stopped && Date.now() < deadline) {
        const src = REST_SOURCES[restIdx];
        try {
          const res = await fetch(src.url, {
            headers: { accept: "application/json", "user-agent": "solana-pulse/0.1" },
            signal: AbortSignal.timeout(3_500),
            cache: "no-store",
          });
          if (!res.ok) throw new Error(String(res.status));
          const t = src.parse((await res.json()) as Record<string, unknown>);
          if (t && t.p > 0 && t.t >= lastTs) {
            lastTs = t.t;
            write(`data: ${JSON.stringify(t)}\n\n`);
          }
        } catch {
          restIdx = (restIdx + 1) % REST_SOURCES.length;
        }
        if (stopped || Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, 1_000));
      }
      stop();
    },
    cancel() {
      stopped = true;
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

export function GET(req: Request) {
  if (isCloudflareWorkers()) return workersStream(req);

  // A hot reload brings a new Feed class: retire the instance built from the old code
  if (g.__pulseFeed && !(g.__pulseFeed instanceof Feed)) {
    (g.__pulseFeed as { stop?: () => void }).stop?.();
    g.__pulseFeed = undefined;
  }
  const feed = (g.__pulseFeed ??= new Feed());
  const enc = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      const write = (s: string) => {
        try {
          ctrl.enqueue(enc.encode(s));
        } catch {
          cleanup();
        }
      };
      const send = (t: Tick) => write(`data: ${JSON.stringify(t)}\n\n`);
      write("retry: 2000\n\n");
      if (feed.last) send(feed.last);
      const off = feed.add(send);
      const keepAlive = setInterval(() => write(": ka\n\n"), 15_000);
      let done = false;
      cleanup = () => {
        if (done) return;
        done = true;
        clearInterval(keepAlive);
        off();
        try {
          ctrl.close();
        } catch {}
      };
      req.signal.addEventListener("abort", cleanup);
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
