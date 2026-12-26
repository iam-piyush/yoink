"use client";

import * as React from "react";
import { Activity, Pause, Play } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { AuthGate } from "@/components/layout/auth-gate";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { DownloadRow } from "@/components/downloads/download-row";
import { useYoink } from "@/components/providers/yoink-provider";
import { useDownloadActions, useDownloads } from "@/hooks/use-downloads";
import { formatSpeed } from "@/lib/format";

const ACTIVE_STATES = new Set(["PROBING", "DOWNLOADING", "PAUSING", "ASSEMBLING"]);

export default function ActiveDownloadsPage() {
  const { setAddModalOpen, liveAggregateSpeedBps, wsStatus } = useYoink();
  const actions = useDownloadActions();
  const { data: items = [], isLoading } = useDownloads({ limit: 200, offset: 0 });

  const { transferring, paused } = React.useMemo(
    () => ({
      transferring: items.filter((d) => ACTIVE_STATES.has(d.state)),
      paused: items.filter((d) => d.state === "PAUSED"),
    }),
    [items]
  );

  const currentSpeed =
    wsStatus === "connected" && liveAggregateSpeedBps !== null
      ? liveAggregateSpeedBps
      : transferring.reduce((sum, d) => sum + (d.current_speed_bps || 0), 0);

  return (
    <div>
      <PageHeader
        title="Active"
        actions={
          <>
            <span className="inline-flex h-8 items-center rounded-[4px] border border-border bg-input px-2.5 font-mono text-xs text-fg tabular-nums">
              {formatSpeed(currentSpeed)}
            </span>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => actions.pauseAll.mutate()}
              disabled={actions.pauseAll.isPending || transferring.length === 0}
            >
              <Pause className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Pause All</span>
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => actions.resumeAll.mutate()}
              disabled={actions.resumeAll.isPending || paused.length === 0}
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Resume All</span>
            </Button>
          </>
        }
      />

      <AuthGate>
        {isLoading ? (
          <Card className="p-8 text-center font-mono text-xs text-fg-muted">
            LOADING
          </Card>
        ) : transferring.length === 0 && paused.length === 0 ? (
          <EmptyState
            icon={Activity}
            title="No active downloads"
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
            {transferring.length > 0 && (
              <Card>
                <CardHeader className="border-b border-border pb-3">
                  <CardTitle className="flex items-center justify-between">
                    <span>Transferring</span>
                    <span className="font-mono text-[10px] text-fg-muted tabular-nums">
                      {transferring.length}
                    </span>
                  </CardTitle>
                </CardHeader>
                <div>
                  {transferring.map((dl) => (
                    <DownloadRow key={dl.id} download={dl} />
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
                  {paused.map((dl) => (
                    <DownloadRow key={dl.id} download={dl} />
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
