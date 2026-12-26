"use client";

import * as React from "react";
import { cn } from "@/lib/utils";

export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  id?: string;
  "aria-label"?: string;
  className?: string;
}

export function Switch({
  checked,
  onCheckedChange,
  disabled = false,
  id,
  "aria-label": ariaLabel,
  className,
}: SwitchProps) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-[4px] border transition-colors duration-150 focus-visible:outline-none focus-visible:border-border-strong disabled:cursor-not-allowed disabled:opacity-45",
        checked
          ? "border-accent bg-accent"
          : "border-border bg-input",
        className
      )}
    >
      <span
        className={cn(
          "pointer-events-none inline-block h-3.5 w-3.5 rounded-[2px] transition-transform duration-150 ease-out",
          checked
            ? "translate-x-[17px] bg-accent-fg"
            : "translate-x-[2px] bg-fg-muted"
        )}
      />
    </button>
  );
}
