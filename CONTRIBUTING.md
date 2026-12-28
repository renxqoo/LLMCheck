# Contributing to LLMCheck

Thank you for your interest in contributing to LLMCheck! This document explains how to set up your local environment, run the quality gates, and submit pull requests.

## Prerequisites

- **Bun >= 1.5.0** (`bun --version`)
- **Git**
- Optional (only needed when testing optional integrations):
  - `ffprobe` / `ffmpeg` for local video container diagnostics
  - Optional Agent SDKs listed in `optionalDependencies` (`@anthropic-ai/claude-agent-sdk`, `@openai/codex-sdk`, `@earendil-works/pi-coding-agent`, `@mariozechner/pi-ai`)

## Local Setup

```bash
git clone https://github.com/renxqoo/llmcheck.git
cd llmcheck
bun install
```

To skip optional Agent SDK downloads on minimal setups:

```bash
bun install --no-optional
```

## Workspace Structure

```text
apps/
  cli/            # CLI, interactive wizard, and local Stdio MCP server
  server/         # Hono v5 REST/SSE API, monitor scheduler, Remote HTTP MCP, SPA host
  web/            # React 19 forensic workbench UI
packages/
  spec/           # Shared Zod v4 contracts & error taxonomy
  wire-proxy/     # Zero-cert loopback audit proxy, redaction, SSRF guard, SSE/WS inspector
  protocols/      # 4 protocol adapters, SSE parsers, tokenizers, pricing, waterfall diagnostics
  drivers/        # Raw HTTP/SSE/WS, official SDKs, and optional Agent SDK drivers
  fingerprint/    # Multi-layer authenticity forensics & adaptive sequence detector
  suites/         # 14 modular audit suites, rubrics, test catalog, and matrix planner
  core/           # Audit orchestration engine, SQLite storage, scoring, reporting, toolkit
  test-fixtures/  # Zero-dependency FaultyRelayMockServer (21 simulated relay fault modes)
```

## Development & Verification Commands

Before opening a pull request, run the full verification gate:

```bash
bun run verify
```

This runs all five checks in sequence:

```bash
bun run check       # TypeScript type checking
bun run lint        # Bun linter
bun run fmt:check   # Code formatting check (run `bun run fmt` to auto-format)
bun test            # Full offline unit, property, fault-matrix, CLI, and server E2E suite
bun run build:web   # Build React 19 Web UI bundle
```

To test a specific package quickly:

```bash
bun test packages/protocols
bun test packages/core
bun test apps/server
```

To start the Web UI and API server locally:

```bash
bun run start
# Open http://127.0.0.1:4318
```

## Testing & Secret Hygiene Rules

1. **All automated tests must run completely offline** using `@llmcheck/test-fixtures` (`FaultyRelayMockServer`) or local loopback fixtures. Never require live API keys or external network access in `bun test`.
2. **Never commit real credentials, production base URLs, SQLite databases, `.pprof` profiles, or live audit exports.**
3. **Preserve workspace boundaries**: import sibling packages by workspace name (e.g. `@llmcheck/protocols`, `@llmcheck/spec`) rather than relative `../../` paths across packages.
4. **Add regression tests** for every bug fix and protocol edge case.

## Commit & Pull Request Guidelines

- Follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`).
- Keep PRs focused on a single concern with a clear description of the motivation and verification steps.
- Ensure CI passes cleanly with zero lint, type, format, or test failures.
