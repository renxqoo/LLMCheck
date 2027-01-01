import React, { useState } from "react";
import {
  DEFAULT_RAMP_CONCURRENCY_STEPS,
  DEFAULT_STABILITY_CONCURRENCY,
  StabilityOptionsSchema,
  resolveStabilityRequestsPerWave,
  type StabilityOptions,
} from "@llmcheck/spec";
import { useI18n } from "../i18n/index.tsx";
import { PositiveIntegerInput } from "./ConcurrencyField.tsx";

export function StabilityFields({
  value = {},
  onChange,
  disabled,
}: {
  value?: Partial<StabilityOptions>;
  onChange: (value: Partial<StabilityOptions>) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const [stepsText, setStepsText] = useState<string>();
  const mode = value.mode ?? "waves";
  const ramp = mode === "ramp-up";
  const steps = value.rampConcurrencySteps;
  const invalidSteps =
    !StabilityOptionsSchema.shape.rampConcurrencySteps.safeParse(steps).success;
  const levels = ramp
    ? (steps ?? DEFAULT_RAMP_CONCURRENCY_STEPS)
    : [value.concurrency ?? DEFAULT_STABILITY_CONCURRENCY];
  const counts = levels.map((level) =>
    resolveStabilityRequestsPerWave(value, level),
  );
  const limited = levels.some((level, i) => level > counts[i]!);
  return (
    <>
      <div className="field-row-3">
        <label className="field">
          {t("稳定性压测模式", "Stability stress mode")}
          <select
            disabled={disabled}
            value={mode}
            onChange={(e) => {
              const mode = e.target.value as StabilityOptions["mode"];
              onChange({
                ...value,
                mode,
                ...(mode === "ramp-up"
                  ? { concurrency: undefined, requestsPerWave: undefined }
                  : { rampConcurrencySteps: undefined }),
              });
            }}
          >
            <option value="waves">{t("并发波次", "Concurrent waves")}</option>
            <option value="ramp-up">{t("阶梯加压", "Ramp-up")}</option>
            <option value="soak">{t("持续浸泡", "Soak")}</option>
          </select>
        </label>
        {ramp ? (
          <label className="field">
            {t("各阶并发数（逗号分隔）", "Concurrency steps (CSV)")}
            <input
              type="text"
              disabled={disabled}
              placeholder={DEFAULT_RAMP_CONCURRENCY_STEPS.join(", ")}
              aria-invalid={invalidSteps || undefined}
              value={stepsText ?? steps?.join(", ") ?? ""}
              onBlur={() => setStepsText(undefined)}
              onChange={(e) => {
                const text = e.target.value;
                setStepsText(text);
                const entries = text.split(/[,，\s]+/).filter(Boolean);
                onChange({
                  ...value,
                  rampConcurrencySteps: entries.length
                    ? entries.map(Number)
                    : undefined,
                });
              }}
            />
            {invalidSteps && (
              <span role="alert" className="form-hint-inline warn">
                {t(
                  "请检查各阶正整数和阶梯数量",
                  "Check the step count and positive integer values",
                )}
              </span>
            )}
          </label>
        ) : (
          <label className="field">
            {t(
              "每个压测用例的并发请求数",
              "Concurrent requests per stress case",
            )}
            <PositiveIntegerInput
              disabled={disabled}
              value={value.concurrency}
              placeholder={String(DEFAULT_STABILITY_CONCURRENCY)}
              onChange={(concurrency) => onChange({ ...value, concurrency })}
            />
          </label>
        )}
        <label className="field">
          {ramp
            ? t("每阶请求数", "Requests per step")
            : t("每波请求数", "Requests per wave")}
          <PositiveIntegerInput
            disabled={disabled}
            value={value.requestsPerWave}
            placeholder={[...new Set(counts)].join(" / ")}
            onChange={(requestsPerWave) =>
              onChange({ ...value, requestsPerWave })
            }
          />
        </label>
      </div>
      {limited && (
        <p className="form-hint-inline warn mt-0">
          {t(
            "并发数高于请求数。要达到目标并发，请增加相应的请求数。",
            "Concurrency exceeds the request count. Increase the count to reach the requested concurrency.",
          )}
        </p>
      )}
    </>
  );
}
