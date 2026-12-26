import * as React from "react";
import { cn } from "@/lib/utils";

export interface ProgressProps {
  value: number | null;
  indeterminate?: boolean;
  tone?: "accent" | "sky" | "emerald" | "amber" | "rose" | "neutral";
  size?: "sm" | "md";
  shimmer?: boolean;
  className?: string;
  "aria-label"?: string;
}

const toneClasses: Record<NonNullable<ProgressProps["tone"]>, string> = {
  accent: "bg-fg",
  sky: "bg-fg",
  emerald: "bg-fg",
  amber: "bg-fg-secondary",
  rose: "bg-rose-500",
  neutral: "bg-fg-muted",
};

export function Progress({
  value,
  indeterminate = false,
  tone = "accent",
  size = "sm",
  shimmer = false,
  className,
  "aria-label": ariaLabel = "Progress",
}: ProgressProps) {
  const clamped =
    value !== null && Number.isFinite(value)
      ? Math.max(0, Math.min(100, value))
      : null;

  const isIndeterminate = indeterminate || clamped === null;
  const scale = isIndeterminate ? 0.3 : clamped / 100;

  return (
    <div
      role="progressbar"
      aria-label={ariaLabel}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={isIndeterminate ? undefined : Math.round(clamped)}
      className={cn(
        "relative w-full overflow-hidden rounded-[2px] bg-elevated ring-1 ring-inset ring-border",
        size === "sm" ? "h-1" : "h-1.5",
        className
      )}
    >
      {isIndeterminate ? (
        <div
          className={cn(
            "absolute inset-y-0 left-0 w-1/3 rounded-[1px] opacity-80 animate-scan-x",
            toneClasses[tone]
          )}
        />
      ) : (
        <div
          className={cn(
            "relative h-full w-full origin-left overflow-hidden transition-transform duration-200 ease-out will-change-transform",
            toneClasses[tone]
          )}
          style={{ transform: `scaleX(${scale})` }}
        >
          {shimmer && (
            <div
              aria-hidden="true"
              className="absolute inset-0 w-1/2 bg-gradient-to-r from-transparent via-canvas/40 to-transparent animate-scan-x"
            />
          )}
        </div>
      )}
    </div>
  );
}
