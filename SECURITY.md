# Security Policy

LLMCheck handles API credentials, inspects raw HTTP/SSE/WebSocket traffic, stores encrypted target records, and dispatches outbound webhooks. We take security vulnerabilities seriously.

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `0.1.x` | Yes       |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, report them privately using GitHub Security Advisories:

1. Go to the repository's **Security** tab on GitHub.
2. Click **Advisories** -> **Report a vulnerability**.
3. Provide a clear description of the issue, affected components, reproduction steps, and potential impact.

We aim to acknowledge reports within **72 hours** and provide a remediation plan or fix as soon as possible.

## Security Hardening Notes for Self-Hosting

When running `apps/server` beyond `127.0.0.1` / `localhost`:

- **API Authentication**: Binding to a non-loopback `--host` (such as `0.0.0.0`) requires `LLMCHECK_API_TOKEN` to be set. The server refuses to start without it.
- **SSRF Protection**: Enable `--block-private-network` or `LLMCHECK_BLOCK_PRIVATE_NETWORK=1` to block outbound probes and webhooks targeting loopback, link-local, cloud metadata (`169.254.169.254`), and RFC 1918/6890 private IP ranges.
- **Credential Encryption**: Stored API keys, custom headers, and webhook URLs are encrypted at rest with AES-256-GCM. Set `LLMCHECK_MASTER_KEY` explicitly when running in ephemeral containers so stored secrets remain readable across restarts.
- **Remote Environment References**: Remote HTTP API callers cannot resolve arbitrary `env:VAR_NAME` references unless explicitly configured; prefer storing encrypted targets or passing scoped credentials.
- **Wire & Report Redaction**: The wire audit proxy strips and redacts credentials (`Authorization`, `x-api-key`, `x-goog-api-key`, `?key=`, webhook tokens) before persisting wire logs or exporting HTML/Markdown/JSON/JUnit reports. Still review exported forensic bundles before sharing them publicly.
