import { useCallback, useEffect, useRef, useState } from "react";

export interface UseCopyClipboardResult {
  copiedKey: string | null;
  copied: boolean;
  copy: (text: string, key?: string) => Promise<boolean>;
  reset: () => void;
}

export function useCopyClipboard(resetMs = 1600): UseCopyClipboardResult {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  const reset = useCallback(() => {
    clearTimer();
    setCopiedKey(null);
  }, [clearTimer]);

  const copy = useCallback(
    async (text: string, key = "default"): Promise<boolean> => {
      try {
        if (
          typeof navigator === "undefined" ||
          !navigator.clipboard ||
          typeof navigator.clipboard.writeText !== "function"
        ) {
          return false;
        }
        await navigator.clipboard.writeText(text);
        clearTimer();
        setCopiedKey(key);
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setCopiedKey(null);
        }, resetMs);
        return true;
      } catch {
        return false;
      }
    },
    [clearTimer, resetMs],
  );

  return {
    copiedKey,
    copied: copiedKey !== null,
    copy,
    reset,
  };
}
