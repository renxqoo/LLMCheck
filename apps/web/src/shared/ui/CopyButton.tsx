import React from "react";
import { useCopyClipboard } from "../../hooks/useCopyClipboard.ts";
import { useI18n } from "../i18n/index.tsx";
import { Icons } from "./Icons.tsx";

export interface CopyButtonProps {
  text: string;
  label?: string;
  copiedLabel?: string;
  className?: string;
  iconSize?: number;
  resetMs?: number;
  onError?: () => void;
}

export function CopyButton({
  text,
  label,
  copiedLabel,
  className = "btn btn-secondary btn-sm",
  iconSize = 13,
  resetMs = 1600,
  onError,
}: CopyButtonProps) {
  const { t } = useI18n();
  const { copied, copy } = useCopyClipboard(resetMs);

  const handleClick = async () => {
    const ok = await copy(text);
    if (!ok) {
      onError?.();
    }
  };

  return (
    <button
      type="button"
      className={className}
      onClick={() => void handleClick()}
    >
      <Icons.Copy size={iconSize} />
      <span>
        {copied
          ? (copiedLabel ?? t("已复制", "Copied"))
          : (label ?? t("复制", "Copy"))}
      </span>
    </button>
  );
}
