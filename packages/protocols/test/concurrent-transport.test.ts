import { expect, spyOn, test } from "bun:test";
import { WireAuditProxy } from "@llmcheck/wire-proxy";
import { executeRawProtocolRequest } from "../src/index.ts";

test("parallel probes need one outbound fetch per request and still pass through their own audit route", async () => {
  const proxy = new WireAuditProxy();
  await proxy.start();
  const upstream = "https://fixture.invalid";
  const gate = Promise.withResolvers<void>();
  const total = 97;
  const destinations: string[] = [];
  const fixture = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (url: RequestInfo | URL) => {
        destinations.push(String(url));
        if (destinations.length === total) gate.resolve();
        await gate.promise;
        return Response.json({
          choices: [
            {
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
        });
      },
      { preconnect: fetch.preconnect },
    ),
  );
  try {
    const routes = Array.from({ length: total }, (_, i) =>
      proxy.registerRoute({
        runId: "parallel",
        caseId: String(i),
        protocol: "openai-chat",
        upstreamBaseUrl: upstream + "/channel-" + i,
      }),
    );
    const send = (index: number, signal?: AbortSignal) =>
      executeRawProtocolRequest(
        routes[index]!.proxyBaseUrl,
        "fixture",
        {
          protocol: "openai-chat",
          model: "m",
          messages: [{ role: "user", content: "test" }],
        },
        { signal },
      );
    const results = await Promise.all(routes.map((_, i) => send(i)));
    expect(results.every((r) => r.ok && r.text === "ok")).toBe(true);
    expect(destinations.sort()).toEqual(
      routes
        .map((_, i) => upstream + "/channel-" + i + "/v1/chat/completions")
        .sort(),
    );
    const exchanges = proxy.getExchanges("parallel");
    expect(exchanges).toHaveLength(total);
    expect(new Set(exchanges.map((x) => x.caseId)).size).toBe(total);
    for (const exchange of exchanges)
      expect(exchange.urlRedacted).toContain(
        "/channel-" + exchange.caseId + "/",
      );
    const ac = new AbortController();
    ac.abort();
    await expect(send(0, ac.signal)).rejects.toThrow();
    proxy.unregisterRoute(routes[0]!.routeId);
    expect((await send(0)).statusCode).toBe(410);
    expect(fixture).toHaveBeenCalledTimes(total);
  } finally {
    gate.resolve();
    fixture.mockRestore();
    await proxy.stop();
  }
});
