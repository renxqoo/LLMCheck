import { LLMCheckError, type DriverId } from "@llmcheck/spec";
import { ClaudeAgentSdkDriver } from "./agents/claude-agent.ts";
import { CodeBuddySdkDriver } from "./agents/codebuddy-agent.ts";
import { CodexSdkDriver } from "./agents/codex-agent.ts";
import { PiAgentDriver } from "./agents/pi-agent.ts";
import { AnthropicSdkDriver } from "./core/anthropic-sdk.ts";
import { GeminiSdkDriver } from "./core/gemini-sdk.ts";
import { OpenAiSdkDriver } from "./core/openai-sdk.ts";
import { RawProtocolDriver } from "./raw-driver.ts";
import type { OptionalModuleLoader } from "./shared/agent-helpers.ts";
import type { DriverAvailability, ExecutionDriver } from "./types.ts";

export class DriverRegistry {
  private readonly drivers = new Map<DriverId, ExecutionDriver>();

  constructor(options: { optionalLoader?: OptionalModuleLoader } = {}) {
    const list: ExecutionDriver[] = [
      new RawProtocolDriver(),
      new OpenAiSdkDriver(),
      new AnthropicSdkDriver(),
      new GeminiSdkDriver(),
      new PiAgentDriver(options.optionalLoader),
      new ClaudeAgentSdkDriver(options.optionalLoader),
      new CodexSdkDriver(options.optionalLoader),
      new CodeBuddySdkDriver(options.optionalLoader),
    ];
    for (const d of list) {
      this.register(d);
    }
  }

  register(driver: ExecutionDriver): void {
    this.drivers.set(driver.id, driver);
  }

  get(id: DriverId): ExecutionDriver {
    const driver = this.drivers.get(id);
    if (!driver) {
      throw new LLMCheckError("DRIVER_UNAVAILABLE", `Unknown driver: ${id}`);
    }
    return driver;
  }

  all(): ExecutionDriver[] {
    return Array.from(this.drivers.values());
  }

  async listAvailability(): Promise<DriverAvailability[]> {
    return Promise.all(this.all().map((d) => d.checkAvailability()));
  }
}
