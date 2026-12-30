import React, { useEffect, useRef, useState } from "react";
import { Icons } from "./Icons.tsx";

export interface ActionDropdownItem {
  id: string;
  label: string;
  hint?: string;
  icon?: React.ReactNode;
  danger?: boolean;
  disabled?: boolean;
  dividerBefore?: boolean;
  onClick: () => void;
}

export interface ActionDropdownProps {
  label: string;
  icon?: React.ReactNode;
  items: readonly ActionDropdownItem[];
  variant?: "default" | "primary" | "secondary";
  size?: "sm" | "md";
  align?: "left" | "right";
  disabled?: boolean;
}

export function ActionDropdown({
  label,
  icon,
  items,
  variant = "default",
  size = "sm",
  align = "right",
  disabled = false,
}: ActionDropdownProps) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const variantClass =
    variant === "primary"
      ? "btn-primary"
      : variant === "secondary"
        ? "btn-secondary"
        : "";
  const sizeClass = size === "sm" ? "btn-sm" : "";

  return (
    <div className="action-dropdown" ref={wrapRef}>
      <button
        type="button"
        className={`btn ${variantClass} ${sizeClass}`.trim()}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {icon}
        <span>{label}</span>
        <Icons.ChevronDown size={12} />
      </button>
      {open && (
        <div className={`action-dropdown-menu align-${align}`} role="menu">
          {items.map((item) => (
            <React.Fragment key={item.id}>
              {item.dividerBefore && <div className="ts-menu-sep" />}
              <button
                type="button"
                role="menuitem"
                className={`ts-menu-item${item.danger ? " danger" : ""}`}
                disabled={item.disabled}
                onClick={() => {
                  setOpen(false);
                  item.onClick();
                }}
              >
                <span className="row gap-xs">
                  {item.icon}
                  <span>{item.label}</span>
                </span>
                {item.hint && (
                  <span className="text-xs muted mono">{item.hint}</span>
                )}
              </button>
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
