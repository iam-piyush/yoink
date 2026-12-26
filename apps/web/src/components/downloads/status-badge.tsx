import { Badge, type BadgeProps } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { DownloadState } from "@/types/contracts";

const STATE_CONFIG: Record<
  DownloadState,
  {
    label: string;
    variant: BadgeProps["variant"];
    dotClass: string;
  }
> = {
  PENDING: { label: "PENDING", variant: "neutral", dotClass: "bg-fg-muted" },
  QUEUED: { label: "QUEUED", variant: "neutral", dotClass: "bg-fg-secondary" },
  PROBING: { label: "PROBING", variant: "neutral", dotClass: "bg-fg animate-pulse" },
  DOWNLOADING: { label: "ACTIVE", variant: "sky", dotClass: "bg-emerald-500 animate-pulse" },
  PAUSING: { label: "PAUSING", variant: "neutral", dotClass: "bg-fg-secondary animate-pulse" },
  PAUSED: { label: "PAUSED", variant: "outline", dotClass: "bg-fg-muted" },
  ASSEMBLING: { label: "ASSEMBLING", variant: "sky", dotClass: "bg-fg animate-pulse" },
  COMPLETED: { label: "DONE", variant: "neutral", dotClass: "bg-emerald-500" },
  FAILED: { label: "FAILED", variant: "rose", dotClass: "bg-rose-500" },
  CANCELLED: { label: "CANCELLED", variant: "outline", dotClass: "bg-fg-muted/60" },
};

export function StatusBadge({ state }: { state: DownloadState }) {
  const cfg = STATE_CONFIG[state] ?? {
    label: state,
    variant: "neutral" as const,
    dotClass: "bg-fg-muted",
  };
  return (
    <Badge variant={cfg.variant}>
      <span className={cn("h-1.5 w-1.5 rounded-full shrink-0", cfg.dotClass)} aria-hidden="true" />
      <span>{cfg.label}</span>
    </Badge>
  );
}
