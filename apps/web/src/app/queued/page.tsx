"use client";

import * as React from "react";
import Link from "next/link";
import { CalendarClock, Clock, Pause, Play, X } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { AuthGate } from "@/components/layout/auth-gate";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { EmptyState } from "@/components/ui/empty-state";
import { StatusBadge } from "@/components/downloads/status-badge";
import { useYoink } from "@/components/providers/yoink-provider";
import { useDownloadActions, useQueue } from "@/hooks/use-downloads";
import { formatBytes, formatDateTime, formatRelativeTime } from "@/lib/format";
import type { DownloadDTO } from "@/types/contracts";

function QueueItemRow({
  download,
  position,
  isScheduled = false,
}: {
  download: DownloadDTO;
  position: number;
  isScheduled?: boolean;
}) {
  const actions = useDownloadActions();

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-4 py-3 transition-colors last:border-b-0 hover:bg-hover/35">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span className="flex h-6 w-7 shrink-0 items-center justify-center rounded-[3px] border border-border bg-input font-mono text-[10px] text-fg-secondary tabular-nums">
          {String(position).padStart(2, "0")}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href={`/downloads/${encodeURIComponent(download.id)}`}
              className="truncate text-[13px] font-medium text-fg hover:underline underline-offset-2"
            >
              {download.filename}
            </Link>
            <StatusBadge state={download.state} />
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[11px] text-fg-muted tabular-nums">
            <span>{download.domain}</span>
            <span>·</span>
            <span>
              {download.total_bytes !== null
                ? formatBytes(download.total_bytes)
                : "—"}
            </span>
            {isScheduled && download.scheduled_at && (
              <>
                <span>·</span>
                <span className="inline-flex items-center gap-1 text-fg-secondary">
                  <CalendarClock className="h-3 w-3" aria-hidden="true" />
                  <span>
                    {formatDateTime(download.scheduled_at)} ({formatRelativeTime(download.scheduled_at)})
                  </span>
                </span>
              </>
            )}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <div className="w-16">
          <Select
            compact
            value={String(download.priority)}
            onChange={(e) =>
              actions.setPriority.mutate({
                id: download.id,
                priority: Number(e.target.value),
              })
            }
            disabled={actions.setPriority.isPending}
            aria-label={`Priority for ${download.filename}`}
            className="font-mono tabular-nums"
          >
            {[10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((p) => (
              <option key={p} value={String(p)}>
                P{p}
              </option>
            ))}
          </Select>
        </div>

        {download.state === "PAUSED" ? (
          <Button
            variant="ghost"
            size="iconSm"
            title="Start"
            aria-label={`Start ${download.filename}`}
            onClick={() => actions.resume.mutate(download.id)}
          >
            <Play className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="iconSm"
            title="Pause"
            aria-label={`Pause ${download.filename}`}
            onClick={() => actions.pause.mutate(download.id)}
          >
            <Pause className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        )}

        <Button
          variant="ghost"
          size="iconSm"
          title="Cancel"
          aria-label={`Cancel ${download.filename}`}
          onClick={() => actions.cancel.mutate(download.id)}
          className="hover:text-rose-500"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

export default function QueuedPage() {
  const { setAddModalOpen } = useYoink();
  const { data: queue, isLoading } = useQueue();

  const { active, readyQueue, scheduled, paused } = React.useMemo(() => {
    const now = Date.now();
    const allQueued = queue?.queued ?? [];
    const future: DownloadDTO[] = [];
    const immediate: DownloadDTO[] = [];

    for (const dl of allQueued) {
      if (dl.scheduled_at && new Date(dl.scheduled_at).getTime() > now) {
        future.push(dl);
      } else {
        immediate.push(dl);
      }
    }

    return {
      active: queue?.active ?? [],
      readyQueue: immediate,
      scheduled: future,
      paused: queue?.paused ?? [],
    };
  }, [queue]);

  const isEmpty =
    readyQueue.length === 0 &&
    scheduled.length === 0 &&
    active.length === 0 &&
    paused.length === 0;

  return (
    <div>
      <PageHeader
        title="Queue"
        actions={
          queue && (
            <Badge variant="neutral" className="h-8 px-2.5 text-[11px] tabular-nums">
              SLOTS {queue.active_count}/{queue.max_concurrent_downloads}
            </Badge>
          )
        }
      />

      <AuthGate>
        {isLoading ? (
          <Card className="p-8 text-center font-mono text-xs text-fg-muted">
            LOADING
          </Card>
        ) : isEmpty ? (
          <EmptyState
            icon={Clock}
            title="Queue empty"
            action={
              <Button
                variant="primary"
                size="sm"
                onClick={() => setAddModalOpen(true)}
              >
                <span>Add URL</span>
              </Button>
            }
          />
        ) : (
          <div className="space-y-4">
            <Card>
              <CardHeader className="border-b border-border pb-3">
                <CardTitle className="flex items-center justify-between">
                  <span>Pending</span>
                  <span className="font-mono text-[10px] text-fg-muted tabular-nums">
                    {readyQueue.length}
                  </span>
                </CardTitle>
              </CardHeader>
              {readyQueue.length === 0 ? (
                <p className="px-4 py-6 text-center font-mono text-xs text-fg-muted">
                  NONE
                </p>
              ) : (
                <div>
                  {readyQueue.map((dl, idx) => (
                    <QueueItemRow key={dl.id} download={dl} position={idx + 1} />
                  ))}
                </div>
              )}
            </Card>

            {scheduled.length > 0 && (
              <Card>
                <CardHeader className="border-b border-border pb-3">
                  <CardTitle className="flex items-center justify-between">
                    <span>Scheduled</span>
                    <span className="font-mono text-[10px] text-fg-muted tabular-nums">
                      {scheduled.length}
                    </span>
                  </CardTitle>
                </CardHeader>
                <div>
                  {scheduled.map((dl, idx) => (
                    <QueueItemRow
                      key={dl.id}
                      download={dl}
                      position={idx + 1}
                      isScheduled
                    />
                  ))}
                </div>
              </Card>
            )}

            {paused.length > 0 && (
              <Card>
                <CardHeader className="border-b border-border pb-3">
                  <CardTitle className="flex items-center justify-between">
                    <span>Paused</span>
                    <span className="font-mono text-[10px] text-fg-muted tabular-nums">
                      {paused.length}
                    </span>
                  </CardTitle>
                </CardHeader>
                <div>
                  {paused.map((dl, idx) => (
                    <QueueItemRow key={dl.id} download={dl} position={idx + 1} />
                  ))}
                </div>
              </Card>
            )}

            {active.length > 0 && (
              <Card>
                <CardHeader className="border-b border-border pb-3">
                  <CardTitle className="flex items-center justify-between">
                    <span>Running</span>
                    <span className="font-mono text-[10px] text-fg-muted tabular-nums">
                      {active.length}/{queue?.max_concurrent_downloads ?? "—"}
                    </span>
                  </CardTitle>
                </CardHeader>
                <div>
                  {active.map((dl, idx) => (
                    <QueueItemRow key={dl.id} download={dl} position={idx + 1} />
                  ))}
                </div>
              </Card>
            )}
          </div>
        )}
      </AuthGate>
    </div>
  );
}
