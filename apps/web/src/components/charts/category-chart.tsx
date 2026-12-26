"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { PieChart as PieIcon } from "lucide-react";
import { formatBytes } from "@/lib/format";
import { useTheme } from "@/components/providers/theme-provider";
import type { NormalizedCategoryStat } from "@/lib/categories";

interface CategoryChartProps {
  stats: NormalizedCategoryStat[];
  mode?: "bar" | "pie";
  height?: number;
}

const DARK_GRAY_RAMP = [
  "#f2f2f2",
  "#d4d4d8",
  "#a1a1aa",
  "#71717a",
  "#52525b",
  "#3f3f46",
  "#27272a",
];

const LIGHT_GRAY_RAMP = [
  "#111111",
  "#27272a",
  "#52525b",
  "#71717a",
  "#a1a1aa",
  "#c4c4ca",
  "#d4d4d8",
];

export function CategoryChart({
  stats,
  mode = "bar",
  height = 260,
}: CategoryChartProps) {
  const { theme } = useTheme();
  const ramp = theme === "dark" ? DARK_GRAY_RAMP : LIGHT_GRAY_RAMP;
  const nonEmpty = stats.filter((s) => s.total_bytes > 0 || s.count > 0);

  if (nonEmpty.length === 0) {
    return (
      <div
        className="flex flex-col items-center justify-center rounded-[4px] border border-dashed border-border bg-input text-center"
        style={{ height }}
      >
        <PieIcon className="mb-2 h-4 w-4 text-fg-muted" aria-hidden="true" />
        <p className="font-mono text-[11px] uppercase tracking-[0.06em] text-fg-muted">
          No data
        </p>
      </div>
    );
  }

  if (mode === "pie") {
    const byteData = nonEmpty.filter((s) => s.total_bytes > 0);
    const list = byteData.length > 0 ? byteData : nonEmpty;
    return (
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center" style={{ minHeight: height }}>
        <div className="h-[220px] flex-1">
          <ResponsiveContainer width="100%" height="100%">
            <PieChart>
              <Pie
                data={list}
                dataKey={byteData.length > 0 ? "total_bytes" : "count"}
                nameKey="label"
                cx="50%"
                cy="50%"
                innerRadius={52}
                outerRadius={82}
                paddingAngle={2}
                isAnimationActive={false}
              >
                {list.map((entry, idx) => (
                  <Cell
                    key={entry.category}
                    fill={ramp[idx % ramp.length]}
                    stroke="var(--surface)"
                    strokeWidth={1.5}
                  />
                ))}
              </Pie>
              <Tooltip
                contentStyle={{
                  backgroundColor: "var(--surface)",
                  borderColor: "var(--border-strong)",
                  borderRadius: 4,
                  fontSize: 11,
                  fontFamily: "var(--font-geist-mono)",
                  color: "var(--text-primary)",
                }}
                formatter={(value: number | string) => [
                  byteData.length > 0 ? formatBytes(Number(value)) : `${value}`,
                  byteData.length > 0 ? "SIZE" : "COUNT",
                ]}
              />
            </PieChart>
          </ResponsiveContainer>
        </div>
        <ul className="space-y-1.5 sm:w-44">
          {nonEmpty.map((item, idx) => (
            <li key={item.category} className="flex items-center justify-between text-xs">
              <span className="flex items-center gap-2 text-fg-secondary">
                <span
                  className="h-2 w-2 rounded-[1px]"
                  style={{ backgroundColor: ramp[idx % ramp.length] }}
                />
                <span>{item.label}</span>
              </span>
              <span className="font-mono text-[11px] text-fg tabular-nums">
                {formatBytes(item.total_bytes)}
              </span>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div style={{ width: "100%", height }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={stats} margin={{ top: 10, right: 16, left: 4, bottom: 0 }}>
          <CartesianGrid
            strokeDasharray="2 4"
            vertical={false}
            stroke="var(--border-subtle)"
          />
          <XAxis
            dataKey="label"
            tick={{ fontSize: 10, fill: "var(--text-muted)", fontFamily: "var(--font-geist-mono)" }}
            tickLine={false}
            axisLine={{ stroke: "var(--border)" }}
          />
          <YAxis
            tickFormatter={(v) => formatBytes(Number(v), 0)}
            tick={{ fontSize: 10, fill: "var(--text-muted)", fontFamily: "var(--font-geist-mono)" }}
            tickLine={false}
            axisLine={false}
            width={62}
          />
          <Tooltip
            cursor={{ fill: "var(--surface-hover)", opacity: 0.45 }}
            contentStyle={{
              backgroundColor: "var(--surface)",
              borderColor: "var(--border-strong)",
              borderRadius: 4,
              fontSize: 11,
              fontFamily: "var(--font-geist-mono)",
              color: "var(--text-primary)",
            }}
            formatter={(value: number | string) => [formatBytes(Number(value)), "BYTES"]}
          />
          <Bar dataKey="total_bytes" radius={[2, 2, 0, 0]} isAnimationActive={false}>
            {stats.map((entry, idx) => (
              <Cell key={entry.category} fill={ramp[idx % ramp.length]} fillOpacity={0.9} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
