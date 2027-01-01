import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { Locale } from "./formatters.ts";

export {
  dedupeAssertionMessage,
  formatAbilityTitle,
  formatDateTime,
  formatDurationCompact,
  formatFlag,
  formatLanguageCode,
  formatLayer,
  formatModality,
  formatPreset,
  formatProtocolCompact,
  formatProtocolLabel,
  formatRubricDescription,
  formatRubricName,
  formatSequenceProtocol,
  formatStatus,
  formatSuite,
  formatThinkingEffort,
  formatVerdict,
  localizeAbilitySummary,
  localizeDetectorEvidence,
  localizeFingerprintLayerSummary,
  localizeRunText,
  type Locale,
} from "./formatters.ts";

export const LOCALE_STORAGE_KEY = "llmcheck_locale";

export function detectInitialLocale(): Locale {
  try {
    const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === "zh" || saved === "en") return saved;
  } catch {
    // ignore storage restrictions
  }
  if (
    typeof navigator !== "undefined" &&
    typeof navigator.language === "string" &&
    navigator.language.toLowerCase().startsWith("zh")
  ) {
    return "zh";
  }
  return "en";
}

interface I18nContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: (zh: string, en: string) => string;
}

const I18nContext = createContext<I18nContextValue>({
  locale: "en",
  setLocale: () => undefined,
  t: (_zh, en) => en,
});

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(detectInitialLocale);

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    try {
      localStorage.setItem(LOCALE_STORAGE_KEY, next);
    } catch {
      // ignore storage restrictions
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
    document.title =
      locale === "zh"
        ? "LLMCheck — 大模型中转站审计与真伪检测工作台"
        : "LLMCheck — LLM Relay Audit & Authenticity Workbench";
  }, [locale]);

  const t = useCallback(
    (zh: string, en: string) => (locale === "zh" ? zh : en),
    [locale],
  );

  const value = useMemo(
    () => ({ locale, setLocale, t }),
    [locale, setLocale, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
