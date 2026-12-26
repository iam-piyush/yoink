"use client";

import * as React from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Activity } from "lucide-react";
import { formatClockLabel, formatSpeed } from "@/lib/format";
import type { SpeedSampleDTO } from "@/types/contracts";

interface ThroughputChartProps {
  samples: SpeedSampleDTO[];
  height?: number;
  compact?: boolean;
}

export function ThroughputChart({
  samples,
  height = 240,
  compact = false,
}: ThroughputChartProps) {
  const chartData = React.useMemo(
    () =>
      samples.map((s) => ({
        time: formatClockLabel(s.recorded_at),
        fullTime: s.recorded_at,
        speedBps: s.aggregate_speed_bps,
        activeCount: s.active_count,
      })),
    [samples]
  );

  if (chartData.length === 0) {
    return (
      <div
        className="flex flex-col items-center justify-center rounded-[4px] border border-dashed border-border bg-input text-center"
        style={{ height }}
      >
        <Activity className="mb-2 h-4 w-4 text-fg-muted" aria-hidden="true" />
        <p className="font-mono text-[11px] uppercase tracking-[0.06em] text-fg-muted">
          No samples
        </p>
      </div>
    );
  }

  return (
    <div style={{ width: "100%", height }}>
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart
          data={chartData}
          margin={compact ? { top: 8, right: 20, left: -4, bottom: 0 } : { top: 10, right: 32, left: 6, bottom: 0 }}
        >
          <defs>
            <linearGradient id="ff-throughput-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--text-primary)" stopOpacity={0.14} />
              <stop offset="100%" stopColor="var(--text-primary)" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid
            strokeDasharray="2 4"
            vertical={false}
            stroke="var(--border-subtle)"
          />
          <XAxis
            dataKey="time"
            tick={{ fontSize: 10, fill: "var(--text-muted)", fontFamily: "var(--font-geist-mono)" }}
            tickLine={false}
            axisLine={{ stroke: "var(--border)" }}
            minTickGap={24}
          />
          <YAxis
            tickFormatter={(v) => formatSpeed(Number(v))}
            tick={{ fontSize: 10, fill: "var(--text-muted)", fontFamily: "var(--font-geist-mono)" }}
            tickLine={false}
            axisLine={false}
            width={compact ? 66 : 78}
          />
          <Tooltip
            cursor={{ stroke: "var(--border-strong)", strokeWidth: 1, strokeDasharray: "2 2" }}
            contentStyle={{
              backgroundColor: "var(--surface)",
              borderColor: "var(--border-strong)",
              borderRadius: 4,
              fontSize: 11,
              fontFamily: "var(--font-geist-mono)",
              color: "var(--text-primary)",
            }}
            formatter={(value: number | string) => [formatSpeed(Number(value)), "RATE"]}
            labelFormatter={(label) => String(label)}
          />
          <Area
            type="monotone"
            dataKey="speedBps"
            stroke="var(--text-primary)"
            strokeWidth={1.5}
            fill="url(#ff-throughput-fill)"
            activeDot={{ r: 3, fill: "var(--text-primary)", stroke: "var(--surface)", strokeWidth: 1.5 }}
            isAnimationActive={false}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}
