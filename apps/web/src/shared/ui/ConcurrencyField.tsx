import React, { createContext, useContext, useState } from "react";
import { ConcurrencySchema, DEFAULT_CONCURRENCY } from "@llmcheck/spec";
import { useI18n } from "../i18n/index.tsx";

const KEY = "llmcheck_concurrency";
interface Preference {
  override?: number;
  setOverride: (value?: number) => void;
  capacity?: number;
}

const ConcurrencyContext = createContext<Preference>({ setOverride: () => {} });

function readPreference() {
  try {
    return ConcurrencySchema.safeParse(Number(localStorage.getItem(KEY))).data;
  } catch {
    return undefined;
  }
}

export function ConcurrencyProvider({
  capacity,
  children,
}: {
  capacity?: number;
  children: React.ReactNode;
}) {
  const [override, setValue] = useState(readPreference);
  function setOverride(value?: number) {
    setValue(value);
    try {
      if (value === undefined) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, String(value));
    } catch {
      // Storage is optional. The current workspace still shares the selection.
    }
  }
  return (
    <ConcurrencyContext.Provider value={{ override, setOverride, capacity }}>
      {children}
    </ConcurrencyContext.Provider>
  );
}

export function PositiveIntegerInput({
  value,
  onChange,
  disabled,
  placeholder,
}: {
  value?: number;
  onChange: (value?: number) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string>();
  const invalid =
    value !== undefined && !ConcurrencySchema.safeParse(value).success;
  return (
    <>
      <input
        type="number"
        inputMode="numeric"
        min={1}
        step={1}
        value={draft ?? value ?? ""}
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        onChange={({ currentTarget: input }) => {
          setDraft(input.value);
          onChange(
            input.validity.badInput
              ? 0
              : input.value === ""
                ? undefined
                : input.valueAsNumber,
          );
        }}
        onBlur={() => setDraft(undefined)}
      />
      {invalid && (
        <span role="alert" className="form-hint-inline warn">
          {t("请输入有效的正整数", "Enter a valid positive integer")}
        </span>
      )}
    </>
  );
}

/** Operation batches take one server slot per model. Cases share a single run. */
export function useConcurrency({
  scope,
  disabled = false,
  defaultValue,
}: {
  scope: "operations" | "cases";
  disabled?: boolean;
  defaultValue?: number;
}) {
  const { t } = useI18n();
  const {
    override: preference,
    setOverride,
    capacity,
  } = useContext(ConcurrencyContext);
  // Keep an active batch on its initial value when another page changes it.
  const [override, setSnapshot] = useState(preference);
  if (!disabled && override !== preference) setSnapshot(preference);
  const [invalid, setInvalid] = useState<number>();
  const fallback = defaultValue ?? DEFAULT_CONCURRENCY;
  const requested = override ?? fallback;
  const concurrency =
    scope === "operations" && capacity !== undefined
      ? Math.min(requested, capacity)
      : requested;
  function change(value?: number) {
    if (value !== undefined && !ConcurrencySchema.safeParse(value).success) {
      setInvalid(value);
      return;
    }
    setInvalid(undefined);
    setOverride(value);
  }
  const automatic =
    defaultValue !== undefined
      ? t(`跟随方案（${fallback}）`, `Playbook (${fallback})`)
      : t(`默认（${fallback}）`, `Default (${fallback})`);
  const field = (
    <div className="concurrency-field">
      <label>
        <span>{t("并发数", "Concurrency")}</span>
        <PositiveIntegerInput
          value={invalid ?? override}
          placeholder={automatic}
          onChange={change}
          disabled={disabled}
        />
      </label>
      {(invalid ?? override) !== undefined && (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={disabled}
          onClick={() => change()}
        >
          {defaultValue !== undefined
            ? t("跟随方案", "Use playbook")
            : t("恢复默认", "Reset")}
        </button>
      )}
      {invalid === undefined && (
        <span className="muted text-xs">
          {concurrency < requested
            ? t(
                `服务端当前最多允许同时执行 ${concurrency} 项，其余排队。`,
                `Server capacity is ${concurrency}. Remaining tasks wait in the queue.`,
              )
            : scope === "cases"
              ? t(
                  "每次运行的并行用例数。各页面共用，仅对新任务生效。",
                  "Concurrent cases per run. Shared across pages for new tasks.",
                )
              : t(
                  "每批同时执行的任务数。各页面共用，仅对新任务生效。",
                  "Parallel tasks per batch. Shared across pages for new tasks.",
                )}
        </span>
      )}
    </div>
  );
  return { concurrency, field, override, valid: invalid === undefined };
}
