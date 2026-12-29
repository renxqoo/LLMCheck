import React, { useEffect, useRef, useState } from "react";
import type { RuleOperator } from "@llmcheck/spec";
import {
  formatRuleTargetValue,
  parseRuleTargetInput,
} from "./testSetHelpers.ts";

interface CsvInputProps {
  value: string;
  disabled?: boolean;
  className?: string;
  placeholder?: string;
  onCommit: (raw: string) => void;
}

/**
 * Text input that keeps a local typing buffer so commas, decimal points (e.g. "0."),
 * and partial numbers are never stripped mid-keystroke, committing on blur or Enter.
 */
export function CsvInput({
  value,
  disabled,
  className,
  placeholder,
  onCommit,
}: CsvInputProps) {
  const [text, setText] = useState(value);

  useEffect(() => {
    setText(value);
  }, [value]);

  const commit = () => {
    onCommit(text);
  };

  return (
    <input
      type="text"
      className={className}
      disabled={disabled}
      placeholder={placeholder}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        }
      }}
    />
  );
}

interface RuleTargetInputProps {
  value: unknown;
  op: RuleOperator;
  syncKey?: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  placeholder?: string;
  onCommit: (parsed: unknown) => void;
}

/**
 * Controlled rule-target input that preserves raw text while focused so typing
 * decimals ("0.", "1.05") or `between` ranges ("10, 100") is never overwritten
 * mid-keystroke, while still propagating parsed values immediately and normalizing on blur.
 */
export function RuleTargetInput({
  value,
  op,
  syncKey,
  disabled,
  className,
  ariaLabel,
  placeholder,
  onCommit,
}: RuleTargetInputProps) {
  const [text, setText] = useState(() => formatRuleTargetValue(value, op));
  const focusedRef = useRef(false);
  const lastSyncRef = useRef(`${syncKey ?? ""}::${op}`);

  useEffect(() => {
    const nextSync = `${syncKey ?? ""}::${op}`;
    const identityChanged = nextSync !== lastSyncRef.current;
    lastSyncRef.current = nextSync;
    if (identityChanged || !focusedRef.current) {
      setText(formatRuleTargetValue(value, op));
    }
  }, [value, op, syncKey]);

  const normalizeAndCommit = (raw: string) => {
    const parsed = parseRuleTargetInput(raw, op);
    onCommit(parsed);
    setText(formatRuleTargetValue(parsed, op));
  };

  return (
    <input
      type="text"
      className={className}
      aria-label={ariaLabel}
      disabled={disabled}
      placeholder={placeholder}
      value={text}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onChange={(e) => {
        const nextRaw = e.target.value;
        setText(nextRaw);
        onCommit(parseRuleTargetInput(nextRaw, op));
      }}
      onBlur={() => {
        focusedRef.current = false;
        normalizeAndCommit(text);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          normalizeAndCommit(text);
        }
      }}
    />
  );
}
