import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1.5 rounded-[3px] border px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-[0.05em] leading-4 whitespace-nowrap",
  {
    variants: {
      variant: {
        neutral: "border-border bg-elevated text-fg-secondary",
        accent: "border-accent bg-accent text-accent-fg",
        sky: "border-border-strong bg-elevated text-fg",
        emerald: "border-border bg-elevated text-fg",
        amber: "border-border bg-elevated text-fg-secondary",
        rose: "border-rose-500/35 bg-rose-500/10 text-rose-600 dark:text-rose-400",
        outline: "border-border bg-transparent text-fg-muted",
      },
    },
    defaultVariants: {
      variant: "neutral",
    },
  }
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}
