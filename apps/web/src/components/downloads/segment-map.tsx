"use client";

import * as React from "react";
import { formatBytes } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { DownloadSegmentDTO, SegmentState } from "@/types/contracts";

interface SegmentMapProps {
  segments: DownloadSegmentDTO[];
  totalBytes: number | null;
}

const SEGMENT_COLORS: Record<SegmentState, string> = {
  COMPLETED: "bg-fg",
  ACTIVE: "bg-fg-secondary",
  PAUSED: "bg-fg-muted/60",
  FAILED: "bg-rose-500",
  PENDING: "bg-fg-muted/20",
};

const SEGMENT_BADGE_VARIANT: Record<
  SegmentState,
  "emerald" | "sky" | "amber" | "rose" | "neutral" | "outline"
> = {
  COMPLETED: "emerald",
  ACTIVE: "sky",
  PAUSED: "outline",
  FAILED: "rose",
  PENDING: "outline",
};

export function SegmentMap({ segments, totalBytes }: SegmentMapProps) {
  const [selectedIndex, setSelectedIndex] = React.useState<number | null>(null);

  const sorted = React.useMemo(
    () => [...segments].sort((a, b) => a.start_byte - b.start_byte),
    [segments]
  );

  if (sorted.length === 0) {
    return (
      <p className="font-mono text-xs text-fg-muted">
        No segments recorded.
      </p>
    );
  }

  const selected =
    selectedIndex !== null
      ? sorted.find((s) => s.segment_index === selectedIndex) ?? null
      : null;

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <div
          className="flex h-6 w-full gap-[2px] overflow-hidden rounded-[3px] border border-border bg-input p-0.5"
          role="list"
          aria-label="Segment map"
        >
          {sorted.map((seg) => {
            const segLength =
              seg.end_byte !== null ? Math.max(1, seg.end_byte - seg.start_byte + 1) : null;
            const weight =
              totalBytes && totalBytes > 0 && segLength !== null
                ? Math.max(0.5, (segLength / totalBytes) * 100)
                : 100 / sorted.length;
            const pct =
              seg.state === "COMPLETED"
                ? 100
                : segLength !== null
                  ? Math.max(0, Math.min(100, (seg.downloaded_bytes / segLength) * 100))
                  : seg.downloaded_bytes > 0
                    ? 100
                    : 0;
            const isSelected = selectedIndex === seg.segment_index;

            return (
              <button
                key={seg.id}
                type="button"
                role="listitem"
                onClick={() =>
                  setSelectedIndex(isSelected ? null : seg.segment_index)
                }
                style={{ flexGrow: weight, flexBasis: 0 }}
                title={`#${seg.segment_index} ${seg.state} ${formatBytes(seg.downloaded_bytes)}${segLength ? ` / ${formatBytes(segLength)}` : ""}`}
                aria-label={`Segment ${seg.segment_index}, ${seg.state}, ${Math.round(pct)} percent`}
                className={cn(
                  "relative h-full min-w-[4px] overflow-hidden rounded-[1px] bg-elevated transition-colors",
                  isSelected && "ring-1 ring-fg"
                )}
              >
                <div
                  className={cn(
                    "relative h-full w-full origin-left overflow-hidden transition-transform duration-200 ease-out will-change-transform",
                    SEGMENT_COLORS[seg.state]
                  )}
                  style={{ transform: `scaleX(${pct / 100})` }}
                >
                  {seg.state === "ACTIVE" && (
                    <div
                      aria-hidden="true"
                      className="absolute inset-0 w-1/2 bg-gradient-to-r from-transparent via-canvas/35 to-transparent animate-scan-x"
                    />
                  )}
                </div>
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[10px] tracking-[0.06em] text-fg-muted">
          {(["COMPLETED", "ACTIVE", "PAUSED", "PENDING", "FAILED"] as SegmentState[]).map(
            (st) => (
              <span key={st} className="inline-flex items-center gap-1.5">
                <span
                  className={cn(
                    "h-2 w-2 rounded-[1px]",
                    SEGMENT_COLORS[st],
                    (st === "PAUSED" || st === "PENDING") && "ring-1 ring-inset ring-border-strong"
                  )}
                />
                <span>{st}</span>
              </span>
            )
          )}
        </div>
      </div>

      {selected && (
        <div className="rounded-[4px] border border-border-strong bg-input px-3 py-2 font-mono text-[11px] tabular-nums">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-fg">
              SEG #{selected.segment_index}
            </span>
            <Badge variant={SEGMENT_BADGE_VARIANT[selected.state]}>
              {selected.state}
            </Badge>
          </div>
          <div className="mt-1.5 grid grid-cols-1 gap-1 text-fg-secondary sm:grid-cols-3">
            <span>
              {selected.start_byte.toLocaleString()}–
              {selected.end_byte !== null ? selected.end_byte.toLocaleString() : "EOF"}
            </span>
            <span>{formatBytes(selected.downloaded_bytes)}</span>
            <span>retries: {selected.retry_count}</span>
          </div>
          {selected.last_error && (
            <p className="mt-1.5 text-rose-500 break-words">
              {selected.last_error}
            </p>
          )}
        </div>
      )}

      <div className="overflow-x-auto rounded-[4px] border border-border">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-border bg-elevated font-mono text-[10px] uppercase tracking-[0.06em] text-fg-muted">
            <tr>
              <th className="px-3 py-2">Seg</th>
              <th className="px-3 py-2">Range</th>
              <th className="px-3 py-2 text-right">Bytes</th>
              <th className="px-3 py-2 text-right">%</th>
              <th className="px-3 py-2">State</th>
              <th className="px-3 py-2 text-right">Retries</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border-subtle">
            {sorted.map((seg) => {
              const segLen =
                seg.end_byte !== null ? Math.max(1, seg.end_byte - seg.start_byte + 1) : null;
              const pct =
                seg.state === "COMPLETED"
                  ? 100
                  : segLen !== null
                    ? Math.max(0, Math.min(100, (seg.downloaded_bytes / segLen) * 100))
                    : null;

              return (
                <tr
                  key={seg.id}
                  onClick={() =>
                    setSelectedIndex(
                      selectedIndex === seg.segment_index ? null : seg.segment_index
                    )
                  }
                  className={cn(
                    "cursor-pointer transition-colors hover:bg-hover/50",
                    selectedIndex === seg.segment_index && "bg-accent-soft"
                  )}
                >
                  <td className="px-3 py-2 font-mono text-fg tabular-nums">
                    #{seg.segment_index}
                  </td>
                  <td className="px-3 py-2 font-mono text-fg-secondary tabular-nums whitespace-nowrap">
                    {seg.start_byte.toLocaleString()} –{" "}
                    {seg.end_byte !== null ? seg.end_byte.toLocaleString() : "∞"}
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-fg tabular-nums whitespace-nowrap">
                    {formatBytes(seg.downloaded_bytes)}
                    {segLen !== null ? ` / ${formatBytes(segLen)}` : ""}
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-fg-secondary tabular-nums">
                    {pct !== null ? `${pct.toFixed(1)}%` : "—"}
                  </td>
                  <td className="px-3 py-2">
                    <Badge variant={SEGMENT_BADGE_VARIANT[seg.state]}>
                      {seg.state}
                    </Badge>
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-fg-secondary tabular-nums">
                    {seg.retry_count}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
