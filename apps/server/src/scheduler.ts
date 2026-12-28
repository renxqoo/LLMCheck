import { redactSecretsInText, type RelayAuditEngine } from "@llmcheck/core";

interface ScheduledMonitorEntry {
  readonly timer: ReturnType<typeof setInterval>;
  readonly intervalSec: number;
}

export class MonitorScheduler {
  private readonly timers = new Map<string, ScheduledMonitorEntry>();
  private unsubscribe: (() => void) | null = null;
  private stopped = false;

  constructor(
    private readonly engine: RelayAuditEngine,
    enabled = true,
  ) {
    if (!enabled) return;
    this.unsubscribe = this.engine.onMonitorChange(() => this.sync());
  }

  sync(): void {
    if (this.stopped) return;
    const monitors = this.engine.listMonitors();
    const activeIds = new Set<string>();

    for (const mon of monitors) {
      if (!mon.enabled) continue;
      activeIds.add(mon.id);
      const existing = this.timers.get(mon.id);
      if (existing && existing.intervalSec === mon.intervalSec) {
        continue;
      }
      if (existing) {
        clearInterval(existing.timer);
      }
      const timer = setInterval(() => {
        if (this.stopped) return;
        void this.engine.runMonitorTick(mon.id).catch((err) => {
          const rawMessage = err instanceof Error ? err.message : String(err);
          console.error(
            `[LLMCheck Scheduler] Monitor "${mon.name}" tick failed:`,
            redactSecretsInText(rawMessage),
          );
        });
      }, mon.intervalSec * 1000);
      this.timers.set(mon.id, { timer, intervalSec: mon.intervalSec });
    }

    for (const [id, entry] of this.timers.entries()) {
      if (!activeIds.has(id)) {
        clearInterval(entry.timer);
        this.timers.delete(id);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const entry of this.timers.values()) {
      clearInterval(entry.timer);
    }
    this.timers.clear();
  }
}
