"use client";

import Link from "next/link";
import { motion } from "framer-motion";
import {
  ArrowRight,
  Chrome,
  Download,
  HardDrive,
} from "lucide-react";
import { AuthGate } from "@/components/layout/auth-gate";
import { Card, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { EmptyState } from "@/components/ui/empty-state";
import { DownloadRow } from "@/components/downloads/download-row";
import { LiveThroughputCanvas } from "@/components/charts/live-throughput-canvas";
import { useYoink } from "@/components/providers/yoink-provider";
import { useBrowserStatus, useDownloads, useStatistics } from "@/hooks/use-downloads";
import { formatBytes, formatRelativeTime, formatSpeed } from "@/lib/format";
import { STAGGER_CONTAINER, STAGGER_ITEM } from "@/lib/motion";

export default function DashboardPage() {
  const { setAddModalOpen, wsStatus, liveAggregateSpeedBps } = useYoink();
  const { data: stats, isLoading: statsLoading } = useStatistics();
  const { data: browserStatus } = useBrowserStatus();
  const { data: recentItems = [], isLoading: recentLoading } = useDownloads({
    limit: 8,
    offset: 0,
  });

  const liveSpeed =
    wsStatus === "connected" && liveAggregateSpeedBps !== null
      ? liveAggregateSpeedBps
      : stats?.current_speed_bps ?? null;

  const isLive = wsStatus === "connected";
  const counts = stats?.counts_by_state ?? {};
  const queuedCount = (counts.QUEUED ?? 0) + (counts.PENDING ?? 0);
  const pausedCount = counts.PAUSED ?? 0;
  const completedCount = counts.COMPLETED ?? 0;
  const failedCount = counts.FAILED ?? 0;

  const diskTotal = stats?.disk?.total_bytes ?? 0;
  const diskUsed = stats?.disk?.used_bytes ?? 0;
  const diskFree = stats?.disk?.free_bytes ?? 0;
  const diskPct = diskTotal > 0 ? (diskUsed / diskTotal) * 100 : null;

  return (
    <motion.div
      variants={STAGGER_CONTAINER}
      initial="hidden"
      animate="visible"
      className="space-y-5"
    >
      <motion.div
        variants={STAGGER_ITEM}
        className="flex flex-wrap items-end justify-between gap-4 border-b border-border pb-4"
      >
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="hatch-bar h-2 w-5" aria-hidden="true" />
            <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-fg-muted">
              Console
            </span>
          </div>
          <h1 className="text-2xl font-semibold tracking-[-0.03em] text-fg">
            Overview
          </h1>
        </div>
        <div className="flex items-center gap-2">
          <Link
            href="/analytics"
            className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-border bg-surface px-3 font-mono text-[11px] uppercase tracking-[0.04em] text-fg-secondary transition-colors hover:border-border-strong hover:text-fg"
          >
            <span>Analytics</span>
            <ArrowRight className="h-3 w-3" aria-hidden="true" />
          </Link>
          <Button variant="primary" size="sm" onClick={() => setAddModalOpen(true)}>
            <span>New</span>
          </Button>
        </div>
      </motion.div>

      <AuthGate>
        <motion.div
          variants={STAGGER_ITEM}
          className="grid grid-cols-1 gap-4 lg:grid-cols-12"
        >
          <Card className="panel-frame lg:col-span-8">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-4">
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-fg-muted">
                    Throughput
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-[3px] border border-border bg-elevated px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-[0.06em] text-fg-secondary">
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        isLive ? "bg-emerald-500" : "bg-fg-muted"
                      }`}
                      aria-hidden="true"
                    />
                    {isLive ? "LIVE" : "POLL"}
                  </span>
                </div>
                <div className="mt-1.5 flex items-baseline gap-3">
                  <span className="kpi-value font-mono font-semibold text-fg tabular-nums">
                    {liveSpeed !== null ? formatSpeed(liveSpeed) : "—"}
                  </span>
                  <span className="font-mono text-[11px] text-fg-muted tabular-nums">
                    {stats?.active_downloads ?? 0} active · {queuedCount} queued
                  </span>
                </div>
              </div>
              <div className="text-right font-mono text-[10px] uppercase tracking-[0.06em] text-fg-muted tabular-nums">
                <div>Total</div>
                <div className="mt-1 text-sm font-medium text-fg normal-case tracking-normal">
                  {stats ? formatBytes(stats.total_downloaded_bytes) : "—"}
                </div>
              </div>
            </div>
            <div className="bg-input/60 px-2 pb-2 pt-3">
              <LiveThroughputCanvas
                liveSpeedBps={liveSpeed}
                seedSamples={stats?.speed_history ?? []}
                isLive={isLive}
                height={228}
                windowSeconds={60}
              />
            </div>
          </Card>

          <Card className="panel-frame flex flex-col divide-y divide-border lg:col-span-4">
            <div className="grid grid-cols-2 divide-x divide-border">
              <Link
                href="/completed"
                className="p-4 transition-colors hover:bg-hover/35"
              >
                <div className="font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted">
                  Done
                </div>
                <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-fg tabular-nums">
                  {statsLoading ? "—" : completedCount}
                </div>
                <div className="mt-0.5 font-mono text-[10px] text-fg-secondary tabular-nums">
                  {stats ? formatBytes(stats.total_completed_bytes) : "—"}
                </div>
              </Link>
              <Link
                href="/failed"
                className="p-4 transition-colors hover:bg-hover/35"
              >
                <div className="font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted">
                  Failed
                </div>
                <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-fg tabular-nums">
                  {statsLoading ? "—" : failedCount}
                </div>
                <div className="mt-0.5 font-mono text-[10px] text-fg-secondary tabular-nums">
                  {pausedCount} paused
                </div>
              </Link>
            </div>

            <div className="space-y-2.5 p-4">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted">
                  <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
                  Disk
                </span>
                <span className="font-mono text-[11px] text-fg-secondary tabular-nums">
                  {diskPct !== null ? `${diskPct.toFixed(1)}%` : "—"}
                </span>
              </div>
              <Progress
                value={diskPct}
                tone={diskPct !== null && diskPct > 90 ? "rose" : "accent"}
                size="md"
                aria-label="Disk usage"
              />
              <div className="flex items-center justify-between font-mono text-[11px] text-fg-muted tabular-nums">
                <span>{stats ? `${formatBytes(diskFree)} free` : "—"}</span>
                <span>{stats && diskTotal > 0 ? formatBytes(diskTotal) : "—"}</span>
              </div>
            </div>

            <div className="flex flex-1 flex-col justify-between gap-3 p-4">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted">
                  <Chrome className="h-3.5 w-3.5" aria-hidden="true" />
                  Extension
                </span>
                <Badge variant={browserStatus?.connected ? "emerald" : "outline"}>
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      browserStatus?.connected ? "bg-emerald-500" : "bg-fg-muted"
                    }`}
                    aria-hidden="true"
                  />
                  <span>{browserStatus?.connected ? "ONLINE" : "IDLE"}</span>
                </Badge>
              </div>
              <div className="space-y-1.5 font-mono text-[11px] tabular-nums">
                <div className="flex items-center justify-between">
                  <span className="text-fg-muted">MODE</span>
                  <span className="uppercase text-fg">{browserStatus?.mode ?? "—"}</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-fg-muted">HOST</span>
                  <span className="text-fg">
                    {browserStatus
                      ? browserStatus.native_host_connected
                        ? "CONNECTED"
                        : "OFFLINE"
                      : "—"}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-fg-muted">PING</span>
                  <span className="text-fg-secondary">
                    {formatRelativeTime(browserStatus?.last_heartbeat_at)}
                  </span>
                </div>
              </div>
              <Link
                href="/browser"
                className="inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-[0.06em] text-fg-muted transition-colors hover:text-fg"
              >
                <span>Settings</span>
                <ArrowRight className="h-3 w-3" aria-hidden="true" />
              </Link>
            </div>
          </Card>
        </motion.div>

        <motion.div variants={STAGGER_ITEM}>
          <Card className="overflow-hidden">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 border-b border-border pb-3">
              <CardTitle>Recent Transfers</CardTitle>
              <Link
                href="/history"
                className="inline-flex items-center gap-1 font-mono text-[10px] uppercase tracking-[0.06em] text-fg-muted transition-colors hover:text-fg"
              >
                <span>All</span>
                <ArrowRight className="h-3 w-3" aria-hidden="true" />
              </Link>
            </CardHeader>
            {recentLoading ? (
              <div className="p-8 text-center font-mono text-xs text-fg-muted">
                LOADING
              </div>
            ) : recentItems.length === 0 ? (
              <div className="p-4">
                <EmptyState
                  icon={Download}
                  title="No transfers"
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
              </div>
            ) : (
              <div>
                {recentItems.map((dl) => (
                  <DownloadRow
                    key={dl.id}
                    download={dl}
                    showChecksum={dl.state === "COMPLETED"}
                    showError={dl.state === "FAILED"}
                    showOpenActions={dl.state === "COMPLETED"}
                  />
                ))}
              </div>
            )}
          </Card>
        </motion.div>
      </AuthGate>
    </motion.div>
  );
}
