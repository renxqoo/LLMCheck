# LLMCheck

[![CI](https://github.com/renxqoo/llmcheck/actions/workflows/ci.yml/badge.svg)](https://github.com/renxqoo/llmcheck/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Bun >= 1.5.0](https://img.shields.io/badge/Bun-%3E%3D1.5.0-fbf0df.svg)](https://bun.sh)

English | [简体中文](README.zh-CN.md)

**LLMCheck** is an open-source **LLM Relay, Proxy & AI Gateway Audit Suite** built on **Bun 1.5**, **Hono v5**, and **React 19**.

Instead of shallow "send `Hello` and check HTTP 200" health checks, LLMCheck performs deep black-box forensics and white-box protocol audits across **protocol compliance, SSE streaming integrity, thinking/reasoning signature passthrough, billing & prompt-cache honesty, multi-layer model authenticity fingerprinting, coding-agent long tasks, and multimodal pipelines** — powered by a single TypeScript engine shared across **CLI, interactive wizard, Local/Remote MCP, Hono v5 API/SSE backend, and Web UI**.

## Highlights

- **4-Protocol Matrix**: OpenAI Chat Completions (`/v1/chat/completions`), OpenAI Responses (`/v1/responses`), Anthropic Messages (`/v1/messages`), and Google Gemini (`:generateContent` / `:streamGenerateContent?alt=sse`).
- **Zero-Cert Loopback Wire Audit Proxy**: Routes Raw and SDK requests through `127.0.0.1` without installing system TLS certificates; redacts credentials (`Authorization`, `x-api-key`, `x-goog-api-key`, `?key=`), inspects byte-level UTF-8 chunk boundaries, detects buffered fake-streaming, and captures replayable JSONL wire logs.
- **3-Tier Execution Drivers**:
  - Strict Raw HTTP / SSE / WebSocket driver
  - Official Core SDKs: `openai`, `@anthropic-ai/sdk`, `@google/genai`
  - Optional Coding Agent SDKs (lazy-loaded in isolated temp sandboxes): Pi (`@earendil-works/pi-coding-agent` / `@mariozechner/pi-ai`), Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`), OpenAI Codex SDK (`@openai/codex-sdk`), and CodeBuddy/WorkBuddy (`@tencent-ai/agent-sdk`).
- **Multi-Layer Model Authenticity Forensics**:
  - Cryptographic reasoning signature presence + **1-byte tampered replay counter-proof** (`thinking.signature`, `thoughtSignature`, `encrypted_content`)
  - Exact tokenizer reconciliation & OLS linear billing audit (`usage`)
  - Single-token distribution fingerprinting (JSD divergence + built-in profile library + `fingerprint.calibrate`)
  - Adaptive sequence detector (including zero-key CLI challenge mode)
  - Multi-depth Needle-in-a-Haystack, context linearity cliff detection, mid-conversation downgrade detection, and batch mixing checks
- **14 Modular Audit Suites & 6 Presets**:
  - Suites: `protocol`, `negative`, `prompt-integrity`, `thinking`, `usage`, `fingerprint`, `long-context`, `capability`, `safety`, `long-task`, `multimodal`, `embeddings`, `stability`, and `scenario`
  - Presets: `smoke`, `standard`, `forensic`, `eval`, `stress`, `full`
- **White-Box Standards, CI Gates & Archival**:
  - Public Test Specification Catalog (`LC-*`) + 3 Standard Rubrics (`strict-official`, `relay-production`, `dev-relaxed`)
  - 9-Stage / 22-Category root-cause diagnostics + 1-click secret-redacted `curl` reproduction
  - 7-Stage latency waterfall (`TTFB / TTFT / TTFR / TTFC / Thinking / Decode / Total`), ITL percentiles, TPS, and economics (`$/1M output`, `TPS/$`)
  - Budget circuit breakers (`maxUsd` / `maxTokens` / `timeoutMs`), `--dry-run` pre-flight cost estimation, Golden Baselines & Run Diff, scheduled SLA Heatmap monitors, Feishu/WeCom/DingTalk/Slack/Generic webhooks, and **HTML / PDF / Markdown / JSON / JUnit XML** exports.

## Prerequisites

- **Bun >= 1.5.0**
- Optional:
  - `ffprobe` for local video container validation in the `multimodal` suite
  - Optional Agent SDKs (installed automatically unless `--no-optional` is passed)

## Quick Start

```bash
git clone https://github.com/renxqoo/llmcheck.git
cd llmcheck
bun install
# Or skip optional coding agent SDKs for a lighter install:
# bun install --no-optional
```

### CLI & Interactive Wizard

```bash
# 1. Inspect runtime, installed drivers, and public test specification catalog
bun run cli doctor
bun run cli catalog

# 2. Launch the interactive audit wizard
bun run cli wizard

# 3. Register a relay target (API key stored AES-256-GCM encrypted, or referenced via env:VAR_NAME)
bun run cli target.add vendor-a \
  --base-url https://api.example-relay.com \
  --api-key env:RELAY_API_KEY \
  --protocols openai-chat,openai-responses,anthropic-messages,gemini-generate

# 4. Run a standard audit with rubric, full trace capture, flake retries, and hard budget cap
bun run cli run --target vendor-a --models claude-opus-4-6 --preset standard \
  --rubric relay-production --trace-mode full --flake-retries 1 --max-budget-usd 0.50

# 5. Inspect timeline, redacted reproduction curl, and pin a Golden Baseline
bun run cli runs.timeline <runId>
bun run cli runs.curl <runId>
bun run cli baseline.set prod-gold <runId>
bun run cli baseline.diff prod-gold <newRunId>

# 6. Run model authenticity forensics
bun run cli fingerprint.check --target vendor-a --model claude-opus-4-6 \
  --protocol anthropic-messages --depth forensic

# 7. Print MCP client configuration (Stdio / Remote HTTP MCP)
bun run cli mcp config
```

### Web UI & Hono v5 API Server

```bash
# Build the React 19 Web UI and start the server on http://127.0.0.1:4318
bun run start
```

Open `http://127.0.0.1:4318` to access the Workbench, Channel Acceptance comparison, Model Authenticity Detector, Runs & Forensics inspector, Monitors, Targets, and Standards catalog.

Select multiple models in the catalog or enter comma-separated IDs. Select all applies to the filtered list. Enter a positive integer in **Concurrency**. The browser remembers it across pages. Clear the field to use the selected playbook's default or 3 when no playbook is selected. Changing the setting leaves active tasks and existing monitors unchanged.

- Quick Authenticity, enrollment and calibration run up to the selected number of models at once. Quick Authenticity returns individual results and supports retries. Keep the calibration page open until all jobs have been submitted.
- Channel Acceptance limits parallel channel–model pairs per round. Home, Workbench and Deep Forensics rotate through models within one run and share its budget. Here the setting limits concurrent cases. For stress tests, specify concurrency per case or enter ramp-up steps separated by commas. Requests per wave or step control the workload independently.
- Each model gets its own monitor. The selection controls parallel monitor creation and concurrent cases within each scheduled run.

The server has no preset concurrency ceiling. Operators can set `LLMCHECK_MAX_CONCURRENT_RUNS` to share a pool of slots across runs and model jobs. Batch jobs then wait for free slots. Actual parallelism depends on available work, local resources and provider limits. A case may issue multiple requests, and in-flight requests may still incur charges after cancellation.

When editing a saved channel, leave the key blank to keep it. Changing the base URL requires a new key and clears the previous headers and query parameters. If another editor has saved changes, reopen the channel before saving.

Quick re-audit reuses a complete recorded plan and the same saved channel version. When a run contains failed or errored cases, the shortcut selects only those cases. Incomplete runs, temporary connections, redacted plans that require new input and external AI judges go through Workbench. Custom TestSets accept at most 24 variants per case and 1,000 total expanded cases.

Remote detector sync accepts the current shared detector bundle. Retired remote manifests and synced JSON or gzip banks are ignored. Local custom enrollments remain available. See the [review, counterexamples and verification limits](docs/invariants.md) (Chinese).

### Run requests and calibration

Pass a raw request or the result of `RunRequestSchema.parse` to `engine.plan` and `engine.startRun`. Use `RunPlanInputSchema` for standalone or resolved plans. A saved or inline TestSet supplies missing fields. For example, `budget: { maxUsd: 1 }` keeps the TestSet timeout and token limit. Set `timeoutMs` explicitly to change it. A request cannot mix inline definitions with saved references.

Channel acceptance checks the selected channel and TestSet versions again after planning. If either changed, refresh and reselect after HTTP 409. For live calibration, create a job with `POST /api/fingerprints/calibrations` and subscribe to `GET /api/fingerprints/calibrations/:id/events`. Reconnecting returns a fresh snapshot. The former `POST /api/fingerprints/calibrate/stream` route has been removed. One-shot requests still use `POST /api/fingerprints/calibrate`.

### Docker (Self-Hosting)

```bash
cp .env.example .env
# Set LLMCHECK_API_TOKEN (required when binding to 0.0.0.0)
docker compose up -d --build
```

## Declarative YAML Examples

Preview any example safely with `--dry-run` (zero network traffic, no API key required):

| Example                                                          | Description                                                                | Preview Command                                                   |
| :--------------------------------------------------------------- | :------------------------------------------------------------------------- | :---------------------------------------------------------------- |
| [examples/llmcheck.yaml](examples/llmcheck.yaml)                 | Standard 4-protocol + multi-SDK audit matrix with budget & quality gate    | `bun run cli run.config examples/llmcheck.yaml --dry-run`         |
| [examples/tool-auto.yaml](examples/tool-auto.yaml)               | Configurable multi-turn tool-calling scenarios across Chat & Responses     | `bun run cli run.config examples/tool-auto.yaml --dry-run`        |
| [examples/agents-30.yaml](examples/agents-30.yaml)               | 30-step multi-Agent SDK (`codex-sdk`, `claude-agent-sdk`, `pi-agent`) task | `bun run cli run.config examples/agents-30.yaml --dry-run`        |
| [examples/gpt6-compat.yaml](examples/gpt6-compat.yaml)           | Multi-model, 4-protocol, 3-thinking-mode & 30-step Pi compatibility matrix | `bun run cli run.config examples/gpt6-compat.yaml --dry-run`      |
| [examples/image-comparison.yaml](examples/image-comparison.yaml) | Image generation comparison via OpenAI SDK (`/v1/images/generations`)      | `bun run cli run.config examples/image-comparison.yaml --dry-run` |

Export reports directly from CLI runs (usable in CI/CD pipelines):

```bash
bun run cli run.config examples/llmcheck.yaml --format html --out forensic-report.html
bun run cli run.config examples/llmcheck.yaml --format junit --out report.xml
```

> Before running any example live (without `--dry-run`), replace `baseUrl` and `models` with your target gateway and set the referenced API key environment variable (e.g. `RELAY_API_KEY` or `IMAGE_TEST_KEY`).

## Configuration & Security

Copy [.env.example](.env.example) to `.env` for local configuration. Key environment variables:

| Variable                         | Default                  | Description                                                                                               |
| :------------------------------- | :----------------------- | :-------------------------------------------------------------------------------------------------------- |
| `LLMCHECK_HOST`                  | `127.0.0.1`              | Server bind address. Non-loopback hosts **require** `LLMCHECK_API_TOKEN`.                                 |
| `LLMCHECK_PORT`                  | `4318`                   | HTTP server port.                                                                                         |
| `LLMCHECK_API_TOKEN`             | _(unset)_                | Bearer token protecting REST API, SSE streams, and `/mcp`.                                                |
| `LLMCHECK_BLOCK_PRIVATE_NETWORK` | `0`                      | Set to `1` (or pass `--block-private-network`) to block probes/webhooks to private/loopback/metadata IPs. |
| `LLMCHECK_DATA_DIR`              | `~/.llmcheck`            | Root directory for SQLite DB, wire logs, event timelines, and artifacts.                                  |
| `LLMCHECK_DB_PATH`               | `<DATA_DIR>/llmcheck.db` | Explicit SQLite database file path.                                                                       |
| `LLMCHECK_MASTER_KEY`            | _(auto-generated)_       | Optional 32-byte key for AES-256-GCM encryption of stored target keys & webhooks.                         |
| `LLMCHECK_PRICING_FILE`          | _(built-in)_             | Optional custom JSON pricing catalog path.                                                                |

See [SECURITY.md](SECURITY.md) for deployment hardening and vulnerability reporting.

## Workspace Architecture

```text
apps/
  cli/            # @llmcheck/cli — CLI, interactive wizard, local Stdio MCP
  server/         # @llmcheck/server — Hono v5 REST/SSE API, scheduler, Remote HTTP MCP, SPA host
  web/            # @llmcheck/web — React 19 forensic workbench SPA (offline-ready, zero CDN fonts)
packages/
  spec/           # @llmcheck/spec — Zod v4 domain contracts & error taxonomy
  wire-proxy/     # @llmcheck/wire-proxy — Loopback audit proxy, redaction, SSRF guard, SSE/WS inspector
  protocols/      # @llmcheck/protocols — 4 protocol adapters, tokenizers, pricing, waterfall diagnostics
  drivers/        # @llmcheck/drivers — Raw HTTP/SSE/WS, official SDKs, optional Agent SDKs, sandboxes
  fingerprint/    # @llmcheck/fingerprint — Multi-layer authenticity forensics & adaptive sequence detector
  suites/         # @llmcheck/suites — 14 audit suites, rubrics, test catalog, matrix planner
  core/           # @llmcheck/core — Audit engine, SQLite repositories, scoring, reporting, toolkit
  test-fixtures/  # @llmcheck/test-fixtures — Zero-dependency FaultyRelayMockServer (21 fault modes)
```

## Verification & Quality Gates

All automated tests run **100% offline** against the built-in `FaultyRelayMockServer` (simulating 21 real-world relay fault modes):

```bash
bun run verify      # Runs check + lint + fmt:check + test + build:web
```

Individual gates:

```bash
bun run check       # TypeScript type checker
bun run lint        # Bun linter
bun run fmt:check   # Formatter check (`bun run fmt` to fix)
bun test            # Full offline unit, property, fault-matrix, CLI & server E2E suite
bun run build:web   # Build React 19 Web UI bundle
```

To verify optional Agent SDKs locally against a loopback SSE fixture (no live API calls):

```bash
bun packages/drivers/test/local-sdk-smoke.ts
```

## Contributing & License

- Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md).
- See [CHANGELOG.md](CHANGELOG.md) for release history.
- Released under the [MIT License](LICENSE).
