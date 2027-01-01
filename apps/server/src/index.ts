import { RelayAuditEngine, redactSecretsInText } from "@llmcheck/core";
import { createLLMCheckServer } from "./app.ts";

const MAX_HTTP_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

function parseArg(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1]! : fallback;
}

const hostname = parseArg("--host", process.env.LLMCHECK_HOST ?? "127.0.0.1");
const rawPort = parseArg("--port", process.env.LLMCHECK_PORT ?? "4318");
const port = Number(rawPort);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(
    `[LLMCheck] Invalid --port "${rawPort}" (expected integer 0..65535).`,
  );
  process.exit(1);
}
const apiToken = process.env.LLMCHECK_API_TOKEN?.trim() || undefined;
const blockPrivateNetwork =
  process.argv.includes("--block-private-network") ||
  process.env.LLMCHECK_BLOCK_PRIVATE_NETWORK === "1";

const isLoopbackHost =
  hostname === "127.0.0.1" ||
  hostname === "localhost" ||
  hostname === "::1" ||
  hostname === "[::1]";

if (!isLoopbackHost && !apiToken) {
  console.error(
    "[LLMCheck] Refusing to bind non-loopback host without LLMCHECK_API_TOKEN set.",
  );
  process.exit(1);
}

const allowCustomSandbox = process.env.LLMCHECK_ALLOW_CUSTOM_SANDBOX === "1";

const rawSlots = process.env.LLMCHECK_MAX_CONCURRENT_RUNS;
const engine = new RelayAuditEngine({
  maxConcurrentRuns: rawSlots === undefined ? undefined : Number(rawSlots),
  blockPrivateNetwork,
  allowEnvRefs: false,
  allowStoredEnvRefs: true,
  allowCustomSandbox,
});
const bundle = createLLMCheckServer({
  engine,
  apiToken,
  allowRemoteEnvRefs: false,
});

const server = Bun.serve({
  hostname,
  port,
  fetch: bundle.app.fetch,
  idleTimeout: 120,
  maxRequestBodySize: MAX_HTTP_REQUEST_BODY_BYTES,
});

console.log(
  `LLMCheck Hono v5 server listening at http://${hostname}:${server.port}`,
);
console.log(`  REST API : http://${hostname}:${server.port}/api/health`);
console.log(`  HTTP MCP : http://${hostname}:${server.port}/mcp`);
if (blockPrivateNetwork) {
  console.log("  SSRF Guard: private/loopback upstream networks BLOCKED");
}

let shutdownPromise: Promise<void> | null = null;
const shutdown = (): Promise<void> => {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    let exitCode = 0;
    const steps: Array<{ name: string; run: () => unknown }> = [
      { name: "server.stop", run: () => server.stop(false) },
      { name: "bundle.close", run: () => bundle.close() },
      { name: "engine.dispose", run: () => engine.dispose() },
    ];
    for (const step of steps) {
      try {
        await step.run();
      } catch (err) {
        exitCode = 1;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `[LLMCheck] Shutdown step "${step.name}" failed:`,
          redactSecretsInText(msg, apiToken ? [apiToken] : undefined),
        );
      }
    }
    process.exit(exitCode);
  })();
  return shutdownPromise;
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
