import type { Context } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";

/** Both Hono reader cancellation and a closed HTTP request end the subscription. */
export function eventStream(
  c: Context,
  send: (stream: SSEStreamingApi, signal: AbortSignal) => Promise<void>,
) {
  return streamSSE(c, async (stream) => {
    const request = c.req.raw.signal;
    if (request.aborted) return;
    const disconnect = new AbortController();
    stream.onAbort(() => disconnect.abort());
    const abort = () => stream.abort();
    request.addEventListener("abort", abort, { once: true });
    const keepalive = setInterval(() => {
      void stream.write(": keepalive\n\n").catch(abort);
    }, 15_000);
    try {
      await send(stream, disconnect.signal);
    } finally {
      clearInterval(keepalive);
      request.removeEventListener("abort", abort);
    }
  });
}
