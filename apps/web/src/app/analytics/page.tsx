"use client";

import * as React from "react";
import { BarChart3 } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { AuthGate } from "@/components/layout/auth-gate";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs } from "@/components/ui/tabs";
import { EmptyState } from "@/components/ui/empty-state";
import { ThroughputChart } from "@/components/charts/throughput-chart";
import { LiveThroughputCanvas } from "@/components/charts/live-throughput-canvas";
import { CategoryChart } from "@/components/charts/category-chart";
import { useYoink } from "@/components/providers/yoink-provider";
import { useStatistics } from "@/hooks/use-downloads";
import { normalizeCategoryStats } from "@/lib/categories";
import { formatBytes, formatSpeed } from "@/lib/format";

export default function AnalyticsPage() {
  const { wsStatus, liveAggregateSpeedBps } = useYoink();
  const { data: stats, isLoading } = useStatistics();
  const [catChartMode, setCatChartMode] = React.useState<"bar" | "pie">("bar");
  const liveSpeed =
    wsStatus === "connected" && liveAggregateSpeedBps !== null
      ? liveAggregateSpeedBps
      : stats?.current_speed_bps ?? null;

  const samples = stats?.speed_history ?? [];
  const counts = stats?.counts_by_state ?? {};
  const categoryStats = React.useMemo(
    () => normalizeCategoryStats(stats?.categories),
    [stats]
  );

  const peakSpeed = React.useMemo(() => {
    if (samples.length === 0) return null;
    return samples.reduce(
      (max, s) => Math.max(max, s.aggregate_speed_bps),
      0
    );
  }, [samples]);

  const hasAnyData = Boolean(
    stats && (stats.total_downloads > 0 || samples.length > 0)
  );

  return (
    <div>
      <PageHeader title="Analytics" />

      <AuthGate>
        {isLoading ? (
          <Card className="p-8 text-center font-mono text-xs text-fg-muted">
            LOADING
          </Card>
        ) : !hasAnyData ? (
          <EmptyState icon={BarChart3} title="No telemetry yet" />
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Card>
                <CardContent className="p-4">
                  <div className="font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted">
                    Total Bytes
                  </div>
                  <div className="mt-2 font-mono text-2xl font-semibold text-fg tabular-nums">
                    {formatBytes(stats?.total_downloaded_bytes ?? 0)}
                  </div>
                  <p className="mt-0.5 font-mono text-[10px] text-fg-muted tabular-nums">
                    {formatBytes(stats?.total_completed_bytes ?? 0)} done
                  </p>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="p-4">
                  <div className="font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted">
                    Peak Rate
                  </div>
                  <div className="mt-2 font-mono text-2xl font-semibold text-fg tabular-nums">
                    {peakSpeed !== null ? formatSpeed(peakSpeed) : "—"}
                  </div>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="p-4">
                  <div className="font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted">
                    Avg Completed
                  </div>
                  <div className="mt-2 font-mono text-2xl font-semibold text-fg tabular-nums">
                    {stats && stats.average_completed_speed_bps > 0
                      ? formatSpeed(stats.average_completed_speed_bps)
                      : "—"}
                  </div>
                </CardContent>
              </Card>
              <Card>
                <CardContent className="p-4">
                  <div className="font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted">
                    Samples
                  </div>
                  <div className="mt-2 font-mono text-2xl font-semibold text-fg tabular-nums">
                    {samples.length}
                  </div>
                </CardContent>
              </Card>
            </div>

            <Card className="panel-frame">
              <CardHeader className="border-b border-border pb-3">
                <div className="flex items-center justify-between">
                  <CardTitle>Live Stream</CardTitle>
                  <span className="font-mono text-sm font-semibold text-fg tabular-nums">
                    {liveSpeed !== null ? formatSpeed(liveSpeed) : "—"}
                  </span>
                </div>
              </CardHeader>
              <CardContent className="bg-input/60 px-2 pb-2 pt-3">
                <LiveThroughputCanvas
                  liveSpeedBps={liveSpeed}
                  seedSamples={samples}
                  isLive={wsStatus === "connected"}
                  height={210}
                  windowSeconds={60}
                />
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="border-b border-border pb-3">
                <CardTitle>History</CardTitle>
              </CardHeader>
              <CardContent className="pt-4">
                <ThroughputChart samples={samples} height={270} />
              </CardContent>
            </Card>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-5">
              <Card className="lg:col-span-3">
                <CardHeader className="flex flex-row items-center justify-between space-y-0 border-b border-border pb-3">
                  <CardTitle>Categories</CardTitle>
                  <Tabs
                    value={catChartMode}
                    onChange={setCatChartMode}
                    options={[
                      { value: "bar", label: "Bar" },
                      { value: "pie", label: "Pie" },
                    ]}
                  />
                </CardHeader>
                <CardContent className="pt-4">
                  <CategoryChart
                    stats={categoryStats}
                    mode={catChartMode}
                    height={250}
                  />
                </CardContent>
              </Card>

              <Card className="lg:col-span-2">
                <CardHeader className="border-b border-border pb-3">
                  <CardTitle>States</CardTitle>
                </CardHeader>
                <CardContent className="pt-2">
                  <dl className="divide-y divide-border-subtle font-mono text-xs">
                    {[
                      ["COMPLETED", counts.COMPLETED ?? 0, "text-fg"],
                      ["ACTIVE", stats?.active_downloads ?? 0, "text-fg"],
                      ["QUEUED", (counts.QUEUED ?? 0) + (counts.PENDING ?? 0), "text-fg-secondary"],
                      ["PAUSED", counts.PAUSED ?? 0, "text-fg-secondary"],
                      ["FAILED", counts.FAILED ?? 0, "text-rose-500"],
                      ["CANCELLED", counts.CANCELLED ?? 0, "text-fg-muted"],
                    ].map(([label, val, tone]) => (
                      <div
                        key={String(label)}
                        className="flex items-center justify-between py-2.5"
                      >
                        <dt className="text-[11px] text-fg-muted">{label}</dt>
                        <dd className={`font-semibold tabular-nums ${tone}`}>
                          {val}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </CardContent>
              </Card>
            </div>
          </div>
        )}
      </AuthGate>
    </div>
  );
}
