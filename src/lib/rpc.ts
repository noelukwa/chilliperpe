import {
  Connection,
  type Commitment,
  type RpcResponseAndContext,
  type SignatureResult,
  type TransactionConfirmationStrategy,
} from "@solana/web3.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * fetch for web3.js that backs off on 429 without logging. web3.js's own retry prints
 * "Server responded with 429. Retrying…" through console.error on every attempt, which
 * Next's dev overlay reports as an error; this does the same retries silently.
 */
const quietFetch: typeof fetch = async (input, init) => {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(input, init);
    if (res.status !== 429 || attempt >= 5) return res;
    const after = Number(res.headers.get("retry-after"));
    await sleep(
      after > 0 ? after * 1000 : 400 * 2 ** attempt + Math.random() * 300,
    );
  }
};

/**
 * Confirm by polling signature status instead of a websocket subscription: the public
 * devnet websocket refuses connections when busy (429), which left trades "Sending…".
 */
function pollingConfirm(conn: Connection) {
  return async (
    strategy: TransactionConfirmationStrategy | string,
    commitment?: Commitment,
  ): Promise<RpcResponseAndContext<SignatureResult>> => {
    const signature =
      typeof strategy === "string" ? strategy : strategy.signature;
    const lastValid =
      typeof strategy === "object" && "lastValidBlockHeight" in strategy
        ? strategy.lastValidBlockHeight
        : null;
    const want = commitment ?? conn.commitment ?? "confirmed";
    const deadline = Date.now() + 90_000;
    for (let i = 0; Date.now() < deadline; i++) {
      const { context, value } = await conn.getSignatureStatuses([signature]);
      const s = value[0];
      if (s?.err) return { context, value: { err: s.err } };
      const level = s?.confirmationStatus;
      const done =
        level === "finalized" ||
        (level === "confirmed" && want !== "finalized") ||
        (level === "processed" && want === "processed");
      if (done) return { context, value: { err: null } };
      // Expired blockhash: the transaction can no longer land
      if (lastValid != null && i % 5 === 4) {
        const height = await conn.getBlockHeight("confirmed");
        if (height > lastValid)
          throw new Error(`Transaction ${signature} expired before it landed`);
      }
      await sleep(800);
    }
    throw new Error(`Transaction ${signature} not confirmed after 90 s`);
  };
}

/** A devnet Connection that stays quiet and keeps working when the public RPC rate-limits. */
export function makeConnection(rpc: string, commitment: Commitment = "confirmed") {
  const conn = new Connection(rpc, {
    commitment,
    disableRetryOnRateLimit: true,
    fetch: quietFetch,
  });
  conn.confirmTransaction = pollingConfirm(conn) as Connection["confirmTransaction"];
  return conn;
}
