import type {
  LocalShellCommandInput,
  LocalShellCommandOutput,
} from "@llmcheck/spec";

function escapeSingleQuotedShell(value: string): string {
  return value.replace(/'/g, `'\\''`);
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

function normalizeEndpointUrl(
  baseUrl: string,
  protocol: LocalShellCommandInput["protocol"],
  model: string,
  stream: boolean,
): string {
  const clean = baseUrl.replace(/\/+$/, "");
  if (protocol === "gemini-generate") {
    const suffix = stream
      ? `/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
      : `/models/${encodeURIComponent(model)}:generateContent`;
    return clean.endsWith("/v1beta")
      ? `${clean}${suffix}`
      : `${clean}/v1beta${suffix}`;
  }
  const path =
    protocol === "anthropic-messages"
      ? "/messages"
      : protocol === "openai-responses"
        ? "/responses"
        : "/chat/completions";
  if (clean.endsWith("/v1")) return `${clean}${path}`;
  return `${clean}/v1${path}`;
}

/**
 * Generates a zero-key-exposure local terminal command (Bash/Zsh or PowerShell).
 * The API key is prompted interactively with hidden echo in the user's own terminal
 * and never enters the browser DOM, server logs, or saved state.
 */
export function generateLocalShellCommand(
  input: LocalShellCommandInput,
): LocalShellCommandOutput {
  const url = normalizeEndpointUrl(
    input.baseUrl,
    input.protocol,
    input.model,
    input.stream,
  );

  let payloadObj: Record<string, unknown>;
  if (input.protocol === "anthropic-messages") {
    payloadObj = {
      model: input.model,
      max_tokens: 4096,
      stream: input.stream,
      messages: [{ role: "user", content: input.prompt }],
      ...(input.reasoningEffort !== "default" &&
      input.reasoningEffort !== "none"
        ? {
            thinking: {
              type: "enabled",
              budget_tokens:
                input.reasoningEffort === "high"
                  ? 2048
                  : input.reasoningEffort === "medium"
                    ? 1536
                    : 1024,
            },
          }
        : {}),
    };
  } else if (input.protocol === "openai-responses") {
    payloadObj = {
      model: input.model,
      input: input.prompt,
      max_output_tokens: 4096,
      stream: input.stream,
      ...(input.reasoningEffort !== "default"
        ? { reasoning: { effort: input.reasoningEffort } }
        : {}),
    };
  } else if (input.protocol === "gemini-generate") {
    payloadObj = {
      contents: [{ role: "user", parts: [{ text: input.prompt }] }],
      generationConfig: {
        maxOutputTokens: 4096,
        ...(input.reasoningEffort !== "default"
          ? {
              thinkingConfig: {
                thinkingBudget:
                  input.reasoningEffort === "none"
                    ? 0
                    : input.reasoningEffort === "low"
                      ? 512
                      : input.reasoningEffort === "medium"
                        ? 1024
                        : 2048,
              },
            }
          : {}),
      },
    };
  } else {
    payloadObj = {
      model: input.model,
      messages: [{ role: "user", content: input.prompt }],
      max_tokens: 4096,
      stream: input.stream,
      ...(input.stream ? { stream_options: { include_usage: true } } : {}),
      ...(input.reasoningEffort !== "default"
        ? { reasoning_effort: input.reasoningEffort }
        : {}),
    };
  }

  const bodyJson = JSON.stringify(payloadObj);

  if (input.shell === "powershell") {
    const authHeaderLine =
      input.protocol === "anthropic-messages"
        ? `  "x-api-key" = $plainKey; "anthropic-version" = "2023-06-01"`
        : input.protocol === "gemini-generate"
          ? `  "x-goog-api-key" = $plainKey`
          : `  "Authorization" = "Bearer $plainKey"`;
    const command = [
      `$sec = Read-Host -Prompt "API Key (hidden)" -AsSecureString`,
      `$plainKey = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))`,
      `$body = '${escapePowerShellSingleQuoted(bodyJson)}'`,
      `$headers = @{ "Content-Type" = "application/json"; ${authHeaderLine} }`,
      `Invoke-RestMethod -Method Post -Uri '${escapePowerShellSingleQuoted(url)}' -Headers $headers -Body $body | ConvertTo-Json -Depth 12`,
      `$plainKey = $null`,
    ].join("\n");
    return {
      shell: "powershell",
      protocol: input.protocol,
      command,
      notes:
        "API Key is prompted locally with hidden input and cleared after the request. Paste the raw output (JSON, SSE, or text) directly into Detector v3 for local parsing and redaction.",
    };
  }

  const authCurlFlags =
    input.protocol === "anthropic-messages"
      ? `-H "x-api-key: $RP_API_KEY" -H "anthropic-version: 2023-06-01"`
      : input.protocol === "gemini-generate"
        ? `-H "x-goog-api-key: $RP_API_KEY"`
        : `-H "Authorization: Bearer $RP_API_KEY"`;

  const command = [
    `printf "API Key (hidden): " >&2; read -rs RP_API_KEY; echo >&2`,
    `curl -sS ${input.stream ? "-N " : ""}-X POST '${escapeSingleQuotedShell(url)}' \\`,
    `  -H "Content-Type: application/json" \\`,
    `  ${authCurlFlags} \\`,
    `  -d '${escapeSingleQuotedShell(bodyJson)}'`,
    `unset RP_API_KEY`,
  ].join("\n");

  return {
    shell: "bash",
    protocol: input.protocol,
    command,
    notes:
      "API Key is read interactively with hidden terminal echo and unset immediately. Paste the full terminal output (SSE, JSON, or plain text) back into LLMCheck for local analysis.",
  };
}
