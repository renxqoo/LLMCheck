export interface CodexRunResult {
  readonly finalResponse?: string;
  readonly items?: unknown[];
  readonly usage?: Record<string, number>;
  readonly reasoning?: string;
}

export interface CodexThread {
  run?(prompt: string, opts?: Record<string, unknown>): Promise<CodexRunResult>;
  runStreamed?(
    prompt: string,
    opts?: Record<string, unknown>,
  ): Promise<{ events: AsyncIterable<Record<string, unknown>> }>;
}

export interface CodexInstance {
  startThread(opts: Record<string, unknown>): CodexThread;
}

export interface CodexSdkModule {
  readonly Codex: new (opts: Record<string, unknown>) => CodexInstance;
}

export function isCodexSdkModule(mod: unknown): mod is CodexSdkModule {
  return Boolean(
    mod &&
    typeof mod === "object" &&
    "Codex" in mod &&
    typeof (mod as { Codex?: unknown }).Codex === "function",
  );
}
