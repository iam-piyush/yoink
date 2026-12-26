import * as React from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center rounded-[6px] border border-dashed border-border bg-surface/60 px-6 py-12 text-center",
        className
      )}
    >
      <div className="mb-3 flex h-9 w-9 items-center justify-center rounded-[4px] border border-border bg-elevated text-fg-muted">
        <Icon className="h-4 w-4" aria-hidden="true" />
      </div>
      <h3 className="font-mono text-xs font-medium uppercase tracking-[0.06em] text-fg">
        {title}
      </h3>
      {description && (
        <p className="mt-1.5 max-w-sm text-xs text-fg-muted">
          {description}
        </p>
      )}
      {action && <div className="mt-4 flex items-center gap-2">{action}</div>}
    </div>
  );
}
