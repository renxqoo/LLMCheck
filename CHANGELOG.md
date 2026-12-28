# Changelog

All notable changes to LLMCheck are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- MIT `LICENSE`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `.env.example`, `Dockerfile`, and `docker-compose.yml`.
- GitHub Actions CI workflow (`.github/workflows/ci.yml`), Dependabot configuration, and issue/PR templates.
- Bilingual documentation (`README.md` and `README.zh-CN.md`).
- `bun run start` convenience script to build the Web UI and launch the Hono v5 server in one command.

### Changed

- Pinned floating `"latest"` dependency specifiers to explicit semver ranges and moved optional coding Agent SDKs to `optionalDependencies`.
- Unified runtime version reporting across CLI, Server, and Web UI from `package.json`.
- Removed external Google Fonts links from `apps/web/index.html` so the Web UI works cleanly offline.
- Normalized cross-package imports to use workspace package names and aligned end-to-end server test placement.

### Removed

- Unused legacy driver re-export shims (`agent-sdks.ts`, `core-sdks.ts`), unused workspace dependency in `@llmcheck/suites`, and private internal verification scripts.

## [0.1.0] - 2026-12-28

### Added

- Core TypeScript monorepo (`@llmcheck/spec`, `@llmcheck/wire-proxy`, `@llmcheck/protocols`, `@llmcheck/drivers`, `@llmcheck/fingerprint`, `@llmcheck/suites`, `@llmcheck/core`, `@llmcheck/test-fixtures`).
- Zero-cert local loopback wire audit proxy with credential redaction, SSRF protection, and byte-level SSE/WebSocket frame inspection.
- Four protocol adapters: OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini.
- 14 modular audit suites, public test specification catalog (`LC-*`), three standard rubrics, and budget circuit breakers.
- Multi-layer model authenticity forensics including cryptographic reasoning signature replay counter-proofs, JSD distribution fingerprinting, and adaptive sequence detection.
- CLI with interactive wizard and local Stdio MCP server (`apps/cli`), Hono v5 REST/SSE/Remote HTTP MCP backend (`apps/server`), and React 19 forensic workbench UI (`apps/web`) with HTML/PDF/Markdown/JSON/JUnit report previews and exports.
