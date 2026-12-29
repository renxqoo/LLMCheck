#!/usr/bin/env bun
import { RelayAuditEngine } from "@llmcheck/core";
import { createLLMCheckCli } from "./app.ts";
import { runInteractiveWizard } from "./wizard.ts";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const isJson = args.includes("--json");
  const engine = new RelayAuditEngine({
    allowCustomSandbox: process.env.LLMCHECK_ALLOW_CUSTOM_SANDBOX !== "0",
  });
  const ac = new AbortController();

  const onSignal = () => {
    ac.abort(new Error("Interrupted by signal"));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    if (
      args[0] === "wizard" ||
      (args.length === 0 && process.stdin.isTTY && process.stdout.isTTY)
    ) {
      const exitCode = await runInteractiveWizard(engine, ac.signal);
      process.exitCode = exitCode;
      return;
    }

    const cli = createLLMCheckCli({
      engine,
      streamLiveEvents: !isJson && args[0] !== "mcp",
      liveStderr: process.stderr,
    });
    const code = await cli.execute(args, undefined, ac.signal);
    process.exitCode = code;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await engine.dispose();
  }
}

await main();
