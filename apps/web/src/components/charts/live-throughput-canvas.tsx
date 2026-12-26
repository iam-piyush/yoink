"use client";

import * as React from "react";
import { formatSpeed } from "@/lib/format";
import { useTheme } from "@/components/providers/theme-provider";
import type { SpeedSampleDTO } from "@/types/contracts";

interface LiveThroughputCanvasProps {
  liveSpeedBps: number | null;
  seedSamples?: SpeedSampleDTO[];
  isLive: boolean;
  height?: number;
  windowSeconds?: number;
}

interface DataPoint {
  t: number;
  v: number;
}

/**
 * 60 FPS monochrome oscilloscope driven purely by measured backend throughput.
 */
export function LiveThroughputCanvas({
  liveSpeedBps,
  seedSamples = [],
  isLive,
  height = 220,
  windowSeconds = 60,
}: LiveThroughputCanvasProps) {
  const { theme } = useTheme();
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const targetSpeedRef = React.useRef<number>(Math.max(0, liveSpeedBps ?? 0));
  const smoothedSpeedRef = React.useRef<number>(Math.max(0, liveSpeedBps ?? 0));
  const pointsRef = React.useRef<DataPoint[]>([]);
  const seededRef = React.useRef(false);
  const hoverXRef = React.useRef<number | null>(null);
  const [hoverReadout, setHoverReadout] = React.useState<{
    x: number;
    y: number;
    speed: number;
    timeLabel: string;
  } | null>(null);
  const [peakBps, setPeakBps] = React.useState<number>(0);

  React.useEffect(() => {
    const val = Math.max(0, liveSpeedBps ?? 0);
    targetSpeedRef.current = val;
    if (val === 0 && !isLive) {
      smoothedSpeedRef.current = 0;
    }
  }, [liveSpeedBps, isLive]);

  React.useEffect(() => {
    if (seededRef.current || seedSamples.length === 0) return;
    const now = Date.now();
    const cutoff = now - windowSeconds * 1000;
    const parsed = seedSamples
      .map((s) => ({
        t: new Date(s.recorded_at).getTime(),
        v: Math.max(0, s.aggregate_speed_bps),
      }))
      .filter((p) => Number.isFinite(p.t) && p.t >= cutoff)
      .sort((a, b) => a.t - b.t);
    if (parsed.length > 0) {
      pointsRef.current = parsed;
      seededRef.current = true;
    }
  }, [seedSamples, windowSeconds]);

  React.useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    const monoFamily =
      (typeof window !== "undefined"
        ? getComputedStyle(document.documentElement)
            .getPropertyValue("--font-geist-mono")
            .trim()
        : "") || "ui-monospace, SFMono-Regular, Menlo, monospace";
    const canvasFont = `10px ${monoFamily}`;

    let rafId = 0;
    let lastSamplePush = 0;
    let lastPeakUpdate = 0;
    let width = container.clientWidth;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      if (!container || !canvas) return;
      width = Math.max(200, container.clientWidth);
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    };
    resize();

    const ro = new ResizeObserver(resize);
    ro.observe(container);

    const sampleIntervalMs = reducedMotion ? 1000 : 120;
    const windowMs = windowSeconds * 1000;

    const initNow = Date.now();
    if (pointsRef.current.length === 0) {
      pointsRef.current = [
        { t: initNow - windowMs, v: targetSpeedRef.current },
        { t: initNow, v: targetSpeedRef.current },
      ];
    }

    const draw = () => {
      if (document.visibilityState === "hidden") {
        rafId = window.requestAnimationFrame(draw);
        return;
      }

      const now = Date.now();
      const target = targetSpeedRef.current;

      const alpha = reducedMotion ? 1 : 0.14;
      smoothedSpeedRef.current += (target - smoothedSpeedRef.current) * alpha;
      if (target === 0 && smoothedSpeedRef.current < 16) {
        smoothedSpeedRef.current = 0;
      }

      if (now - lastSamplePush >= sampleIntervalMs) {
        pointsRef.current.push({ t: now, v: smoothedSpeedRef.current });
        const cutoff = now - windowMs - 1000;
        while (pointsRef.current.length > 2 && (pointsRef.current[0]?.t ?? now) < cutoff) {
          pointsRef.current.shift();
        }
        lastSamplePush = now;
      }

      const pts = pointsRef.current;
      let maxVal = target;
      for (let i = 0; i < pts.length; i++) {
        const val = pts[i]!.v;
        if (val > maxVal) maxVal = val;
      }
      if (now - lastPeakUpdate > 500) {
        setPeakBps(Math.round(maxVal));
        lastPeakUpdate = now;
      }

      const yMax = Math.max(1024 * 1024, maxVal * 1.18);

      const padLeft = 80;
      const padRight = 14;
      const padTop = 18;
      const padBottom = 26;
      const plotW = Math.max(10, width - padLeft - padRight);
      const plotH = Math.max(10, height - padTop - padBottom);

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      const isDark = theme === "dark";
      const gridColor = isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.07)";
      const labelColor = isDark ? "rgba(158,158,164,0.72)" : "rgba(82,82,91,0.78)";
      const strokeColor =
        maxVal > 0
          ? isDark
            ? "#e4e4e7"
            : "#18181b"
          : isDark
            ? "#3f3f46"
            : "#a1a1aa";
      const tipFill = maxVal > 0 ? (isDark ? "#f4f4f5" : "#111111") : strokeColor;

      ctx.font = canvasFont;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      const rows = 4;
      for (let i = 0; i <= rows; i++) {
        const ratio = i / rows;
        const y = Math.round(padTop + plotH * (1 - ratio)) + 0.5;
        ctx.strokeStyle = gridColor;
        ctx.lineWidth = 1;
        ctx.setLineDash(i === 0 ? [] : [2, 4]);
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(width - padRight, y);
        ctx.stroke();

        ctx.setLineDash([]);
        ctx.fillStyle = labelColor;
        const tickVal = yMax * ratio;
        ctx.fillText(tickVal < 10 ? "0 B/s" : formatSpeed(tickVal), padLeft - 10, y);
      }

      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (const sec of [windowSeconds, Math.round(windowSeconds / 2), 0]) {
        const x = padLeft + plotW * (1 - sec / windowSeconds);
        ctx.fillStyle = labelColor;
        ctx.fillText(sec === 0 ? "now" : `-${sec}s`, x, height - padBottom + 8);
      }

      const mapX = (t: number) => padLeft + plotW * (1 - (now - t) / windowMs);
      const mapY = (v: number) => padTop + plotH * (1 - Math.min(1, Math.max(0, v / yMax)));

      const coords: Array<{ x: number; y: number; t: number; v: number }> = [];
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i]!;
        const x = mapX(p.t);
        if (x < padLeft - 20) continue;
        coords.push({
          x: Math.max(padLeft, Math.min(width - padRight, x)),
          y: mapY(p.v),
          t: p.t,
          v: p.v,
        });
      }
      const tipX = width - padRight;
      const tipY = mapY(smoothedSpeedRef.current);
      coords.push({ x: tipX, y: tipY, t: now, v: smoothedSpeedRef.current });

      if (coords.length >= 2) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(padLeft, padTop - 4, plotW + 6, plotH + 8);
        ctx.clip();

        const buildCurve = () => {
          ctx.beginPath();
          ctx.moveTo(coords[0]!.x, coords[0]!.y);
          for (let i = 1; i < coords.length - 1; i++) {
            const xc = (coords[i]!.x + coords[i + 1]!.x) / 2;
            const yc = (coords[i]!.y + coords[i + 1]!.y) / 2;
            ctx.quadraticCurveTo(coords[i]!.x, coords[i]!.y, xc, yc);
          }
          const last = coords[coords.length - 1]!;
          ctx.lineTo(last.x, last.y);
        };

        // Subtle monochrome gradient fill (zero neon glow)
        buildCurve();
        ctx.lineTo(tipX, padTop + plotH);
        ctx.lineTo(coords[0]!.x, padTop + plotH);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
        if (maxVal > 0) {
          grad.addColorStop(0, isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.09)");
          grad.addColorStop(1, "rgba(0,0,0,0)");
        } else {
          grad.addColorStop(0, isDark ? "rgba(255,255,255,0.025)" : "rgba(0,0,0,0.02)");
          grad.addColorStop(1, "rgba(0,0,0,0)");
        }
        ctx.fillStyle = grad;
        ctx.fill();

        buildCurve();
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = 1.5;
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.stroke();
        ctx.restore();

        // Crisp square tip marker matching architectural aesthetic
        ctx.fillStyle = tipFill;
        ctx.fillRect(tipX - 2.5, tipY - 2.5, 5, 5);
        ctx.strokeStyle = isDark ? "#0f0f10" : "#ffffff";
        ctx.lineWidth = 1;
        ctx.strokeRect(tipX - 3, tipY - 3, 6, 6);

        const hx = hoverXRef.current;
        if (hx !== null && hx >= padLeft && hx <= width - padRight) {
          let nearest = coords[0]!;
          let bestDist = Infinity;
          for (let i = 0; i < coords.length; i++) {
            const d = Math.abs(coords[i]!.x - hx);
            if (d < bestDist) {
              bestDist = d;
              nearest = coords[i]!;
            }
          }
          ctx.strokeStyle = isDark ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.22)";
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 3]);
          ctx.beginPath();
          ctx.moveTo(nearest.x, padTop);
          ctx.lineTo(nearest.x, padTop + plotH);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.fillStyle = isDark ? "#f2f2f2" : "#111111";
          ctx.fillRect(nearest.x - 2.5, nearest.y - 2.5, 5, 5);
        }
      }

      ctx.restore();
      rafId = window.requestAnimationFrame(draw);
    };

    rafId = window.requestAnimationFrame(draw);
    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [height, isLive, theme, windowSeconds]);

  const handlePointerMove = (event: React.MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const width = rect.width;
    hoverXRef.current = x;
    const padLeft = 80;
    const padRight = 14;
    const plotW = Math.max(10, width - padLeft - padRight);
    if (x < padLeft || x > width - padRight) {
      setHoverReadout(null);
      return;
    }
    const now = Date.now();
    const targetTime = now - (1 - (x - padLeft) / plotW) * windowSeconds * 1000;
    const pts = pointsRef.current;
    let nearest: DataPoint = { t: now, v: smoothedSpeedRef.current };
    let bestDiff = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const diff = Math.abs(pts[i]!.t - targetTime);
      if (diff < bestDiff) {
        bestDiff = diff;
        nearest = pts[i]!;
      }
    }
    const timeLabel = new Date(nearest.t).toLocaleTimeString([], {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    setHoverReadout({
      x: Math.min(width - 136, Math.max(padLeft, x + 10)),
      y: 10,
      speed: nearest.v,
      timeLabel,
    });
  };

  return (
    <div
      ref={containerRef}
      onMouseMove={handlePointerMove}
      onMouseLeave={() => {
        hoverXRef.current = null;
        setHoverReadout(null);
      }}
      className="relative w-full select-none cursor-crosshair"
      style={{ height }}
      aria-label="Live download throughput chart"
    >
      <canvas ref={canvasRef} className="block" />
      <div className="pointer-events-none absolute right-3 top-1 flex items-center gap-2 font-mono text-[10px] tracking-[0.04em] text-fg-muted tabular-nums">
        <span>PEAK {peakBps > 0 ? formatSpeed(peakBps) : "0 B/s"}</span>
        <span className="h-2.5 w-px bg-border" aria-hidden="true" />
        <span>{windowSeconds}S</span>
      </div>
      {hoverReadout && (
        <div
          className="pointer-events-none absolute rounded-[3px] border border-border-strong bg-surface px-2 py-1 font-mono text-[10px] text-fg tabular-nums"
          style={{ left: hoverReadout.x, top: hoverReadout.y }}
        >
          <span className="mr-2 text-fg-muted">{hoverReadout.timeLabel}</span>
          <span className="font-medium text-fg">{formatSpeed(hoverReadout.speed)}</span>
        </div>
      )}
    </div>
  );
}
