import { randomUUID } from "node:crypto";
import type { AlertWebhook, MonitorRecord, MonitorTick } from "@llmcheck/spec";
import {
  redactSecretsInText,
  redactUrl,
  validateOutboundUrl,
} from "@llmcheck/wire-proxy";
import { aadForMonitorWebhook, resolveApiKeyRef } from "./secrets.ts";
import type { AlertDeliveryInput } from "./storage/interfaces.ts";

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [0, 1000, 4000, 16000];
const DEFAULT_WEBHOOK_CONCURRENCY = 4;
const WEBHOOK_REQUEST_TIMEOUT_MS = 10_000;

export interface AlertDeliveryStore {
  readonly dataDir: string;
  recordAlertDelivery(entry: AlertDeliveryInput): void;
}

export interface DispatchMonitorAlertsParams {
  readonly store: AlertDeliveryStore;
  readonly monitor: MonitorRecord;
  readonly tick: MonitorTick;
  readonly consecutiveFailures: number;
  readonly blockPrivateNetwork?: boolean;
  readonly retryDelaysMs?: readonly number[];
  readonly maxConcurrency?: number;
  readonly signal?: AbortSignal;
  readonly retrySignal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function buildWebhookPayload(
  webhook: AlertWebhook,
  monitor: MonitorRecord,
  tick: MonitorTick,
  consecutiveFailures: number,
): Record<string, unknown> {
  const isDriftAlert = tick.available && tick.driftDetected === true;
  const headline = isDriftAlert
    ? `[LLMCheck Drift Alert] Monitor "${monitor.name}" (${monitor.targetName} / ${monitor.model}) detected sustained model downgrade (${consecutiveFailures} consecutive checks, fullBlood=${tick.fullBloodScore ?? "n/a"}/100, ewma=${tick.ewmaScore ?? "n/a"})`
    : `[LLMCheck Alert] Monitor "${monitor.name}" (${monitor.targetName} / ${monitor.model}) failed ${consecutiveFailures} consecutive checks`;
  const detail = isDriftAlert
    ? `Protocol=${monitor.protocol} FullBlood=${tick.fullBloodScore ?? "n/a"} JSD=${tick.fingerprintJsd ?? "n/a"} CUSUM=${tick.cusumNeg ?? "n/a"} CheckedAt=${tick.checkedAt}`
    : `Protocol=${monitor.protocol} Error=${tick.errorCode ?? "unavailable"} Latency=${Math.round(tick.latencyMs)}ms CheckedAt=${tick.checkedAt}`;

  switch (webhook.format) {
    case "feishu":
      return { msg_type: "text", content: { text: `${headline}\n${detail}` } };
    case "wecom":
      return {
        msgtype: "markdown",
        markdown: { content: `**${headline}**\n> ${detail}` },
      };
    case "dingtalk":
      return { msgtype: "text", text: { content: `${headline}\n${detail}` } };
    case "slack":
      return { text: `*${headline}*\n${detail}` };
    case "telegram":
      return { text: `${headline}\n${detail}` };
    default:
      return {
        event: "monitor.alert",
        monitor: {
          id: monitor.id,
          name: monitor.name,
          targetName: monitor.targetName,
          model: monitor.model,
        },
        tick,
        consecutiveFailures,
        message: headline,
      };
  }
}

async function deliverSingleWebhook(
  webhook: AlertWebhook,
  params: DispatchMonitorAlertsParams,
  delays: readonly number[],
  doFetch: typeof fetch,
): Promise<void> {
  const payload = buildWebhookPayload(
    webhook,
    params.monitor,
    params.tick,
    params.consecutiveFailures,
  );
  let lastError: string | undefined;
  let sent = false;
  let attempts = 0;

  const redactedWebhookUrl = redactUrl(webhook.url);
  const webhookSecrets = [webhook.url];
  const scrubErr = (raw: string) =>
    redactSecretsInText(raw, webhookSecrets).slice(0, 400);
  const webhookAad = aadForMonitorWebhook(params.monitor.name);

  const retryOrAbortSignal =
    params.signal && params.retrySignal
      ? AbortSignal.any([params.signal, params.retrySignal])
      : (params.signal ?? params.retrySignal);

  for (let i = 0; i < delays.length; i++) {
    if (params.signal?.aborted) {
      lastError = lastError ?? "Alert dispatch aborted";
      break;
    }
    if (i > 0 && params.retrySignal?.aborted) {
      lastError = lastError ?? "Alert retry cancelled during shutdown";
      break;
    }
    const delayMs = delays[i] ?? 0;
    if (delayMs > 0) {
      const sleepSignal = i === 0 ? params.signal : retryOrAbortSignal;
      const slept = await abortableSleep(delayMs, sleepSignal);
      if (!slept) {
        lastError = lastError ?? "Alert dispatch aborted";
        break;
      }
    }
    if (params.signal?.aborted || (i > 0 && params.retrySignal?.aborted)) {
      lastError = lastError ?? "Alert dispatch aborted";
      break;
    }
    try {
      // Re-validate outbound URL on every retry attempt to close DNS-rebinding TOCTOU windows
      await validateOutboundUrl(webhook.url, {
        blockPrivateNetwork: params.blockPrivateNetwork,
      });
    } catch (err) {
      lastError = scrubErr(err instanceof Error ? err.message : String(err));
      break;
    }

    attempts += 1;
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (webhook.secretHeader && webhook.secretHeader !== "***") {
        const plainSecret = resolveApiKeyRef(
          webhook.secretHeader,
          params.store.dataDir,
          {
            allowEnv: false,
            allowEnc: true,
            aad: webhookAad,
          },
        );
        webhookSecrets.push(plainSecret);
        headers["x-llmcheck-secret"] = plainSecret;
      }
      const timeoutSignal = AbortSignal.timeout(WEBHOOK_REQUEST_TIMEOUT_MS);
      const fetchSignal = params.signal
        ? AbortSignal.any([timeoutSignal, params.signal])
        : timeoutSignal;
      const resp = await doFetch(webhook.url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        redirect: "manual",
        signal: fetchSignal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        lastError = `Webhook redirect blocked (HTTP ${resp.status})`;
        break;
      }
      if (resp.ok) {
        sent = true;
        break;
      }
      lastError = `HTTP ${resp.status}`;
    } catch (err) {
      lastError = scrubErr(err instanceof Error ? err.message : String(err));
      if (params.signal?.aborted) {
        break;
      }
    }
  }

  params.store.recordAlertDelivery({
    id: `alt_${randomUUID().slice(0, 10)}`,
    monitorId: params.monitor.id,
    tickId: params.tick.id,
    webhookUrl: redactedWebhookUrl,
    status: sent ? "sent" : "failed",
    attemptCount: attempts,
    lastError: sent ? undefined : lastError ? scrubErr(lastError) : undefined,
  });
}

export async function dispatchMonitorAlerts(
  params: DispatchMonitorAlertsParams,
): Promise<void> {
  const webhooks = params.monitor.webhooks;
  if (webhooks.length === 0) return;

  const doFetch = params.fetcher ?? fetch;
  const delays = params.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const maxConcurrency = Number.isFinite(params.maxConcurrency)
    ? Math.max(1, Math.floor(params.maxConcurrency!))
    : DEFAULT_WEBHOOK_CONCURRENCY;
  const workerCount = Math.min(maxConcurrency, webhooks.length);

  let nextIndex = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < webhooks.length) {
      if (params.signal?.aborted) break;
      const webhook = webhooks[nextIndex++];
      if (!webhook) break;
      try {
        await deliverSingleWebhook(webhook, params, delays, doFetch);
      } catch {
        // Isolate single-webhook failure so sibling webhooks continue delivering
      }
    }
  });

  await Promise.allSettled(workers);
}
