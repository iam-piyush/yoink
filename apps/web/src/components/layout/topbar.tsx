"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { motion, useAnimationControls } from "framer-motion";
import {
  Menu,
  Moon,
  Search,
  Sun,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/components/providers/theme-provider";
import { useYoink } from "@/components/providers/yoink-provider";
import { useStatistics } from "@/hooks/use-downloads";
import { formatSpeed } from "@/lib/format";
import { cn } from "@/lib/utils";

interface TopbarProps {
  onOpenMenu: () => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
}

export function Topbar({ onOpenMenu, searchInputRef }: TopbarProps) {
  const router = useRouter();
  const { theme, toggleTheme } = useTheme();
  const {
    wsStatus,
    liveAggregateSpeedBps,
    globalSearch,
    setGlobalSearch,
    setAddModalOpen,
  } = useYoink();
  const { data: stats } = useStatistics();

  const speedBps =
    wsStatus === "connected" && liveAggregateSpeedBps !== null
      ? liveAggregateSpeedBps
      : stats?.current_speed_bps ?? null;

  const numericSpeed = Math.max(0, speedBps ?? 0);
  const prevSpeedRef = React.useRef<number | null>(null);
  const resetTimerRef = React.useRef<number | undefined>(undefined);
  const [trend, setTrend] = React.useState<"flat" | "up" | "down">("flat");
  const [pulseId, setPulseId] = React.useState(0);
  const chipControls = useAnimationControls();

  React.useEffect(() => {
    const prev = prevSpeedRef.current;
    prevSpeedRef.current = numericSpeed;
    if (prev === null) return;

    const delta = numericSpeed - prev;
    const droppedToZero = numericSpeed === 0 && prev > 0;
    if (!droppedToZero && Math.abs(delta) < 1024) return;

    setTrend(delta > 0 ? "up" : "down");
    setPulseId((n) => n + 1);
    void chipControls.start({
      scale: [1, 1.05, 1],
      transition: { duration: 0.28, ease: [0.22, 1, 0.36, 1] },
    });

    if (resetTimerRef.current !== undefined) {
      window.clearTimeout(resetTimerRef.current);
    }
    resetTimerRef.current = window.setTimeout(() => {
      setTrend("flat");
    }, 2000);
  }, [numericSpeed, chipControls]);

  React.useEffect(() => {
    return () => {
      if (resetTimerRef.current !== undefined) {
        window.clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const q = globalSearch.trim();
    router.push(q ? `/history?q=${encodeURIComponent(q)}` : "/history");
  };

  return (
    <header className="surface-glass sticky top-0 z-20 flex h-14 items-center justify-between gap-3 border-b border-border px-4 lg:px-8">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <button
          type="button"
          onClick={onOpenMenu}
          aria-label="Open navigation menu"
          className="rounded-[4px] p-1.5 text-fg-secondary transition-colors hover:bg-hover hover:text-fg lg:hidden"
        >
          <Menu className="h-4 w-4" aria-hidden="true" />
        </button>

        <form onSubmit={handleSearchSubmit} className="relative w-full max-w-sm">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-muted"
            aria-hidden="true"
          />
          <input
            ref={searchInputRef}
            type="search"
            value={globalSearch}
            onChange={(e) => setGlobalSearch(e.target.value)}
            placeholder="search downloads..."
            aria-label="Search downloads"
            className="h-8 w-full rounded-[4px] border border-border bg-input pl-8 pr-9 font-mono text-xs text-fg placeholder:text-fg-muted transition-[border-color,background-color] duration-150 hover:border-border-strong/60 focus-visible:border-border-strong focus-visible:bg-surface focus-visible:outline-none"
          />
          <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-[3px] border border-border bg-elevated px-1.5 py-0.5 font-mono text-[10px] leading-none text-fg-muted">
            /
          </kbd>
        </form>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <motion.div
          animate={chipControls}
          className={cn(
            "hidden h-8 items-center gap-2 rounded-[4px] border px-2.5 font-mono text-xs tabular-nums transition-colors duration-300 md:flex",
            trend === "up"
              ? "border-emerald-500/45 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
              : trend === "down"
                ? "border-rose-500/45 bg-rose-500/10 text-rose-600 dark:text-rose-400"
                : "border-border bg-input text-fg"
          )}
          title="Aggregate throughput"
        >
          <span className="relative flex h-2 w-2 items-center justify-center" aria-hidden="true">
            {pulseId > 0 && trend !== "flat" && (
              <motion.span
                key={pulseId}
                initial={{ scale: 1, opacity: 0.75 }}
                animate={{ scale: 2.6, opacity: 0 }}
                transition={{ duration: 0.55, ease: "easeOut" }}
                className={cn(
                  "absolute inline-flex h-full w-full rounded-full",
                  trend === "up" ? "bg-emerald-500" : "bg-rose-500"
                )}
              />
            )}
            <span
              className={cn(
                "relative h-1.5 w-1.5 rounded-full transition-colors duration-300",
                trend === "up"
                  ? "bg-emerald-500"
                  : trend === "down"
                    ? "bg-rose-500"
                    : numericSpeed > 0
                      ? "bg-fg"
                      : "bg-fg-muted/60"
              )}
            />
          </span>
          <span className="text-[10px] tracking-[0.06em] text-fg-muted">RATE</span>
          <span className="min-w-[66px] text-right">
            {speedBps !== null ? formatSpeed(speedBps) : "0 B/s"}
          </span>
        </motion.div>

        <Button
          variant="ghost"
          size="icon"
          onClick={toggleTheme}
          aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
        >
          {theme === "dark" ? (
            <Sun className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <Moon className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </Button>

        <Button
          variant="primary"
          size="sm"
          onClick={() => setAddModalOpen(true)}
          className="h-8 px-3 font-mono text-[11px] uppercase tracking-[0.04em]"
        >
          <span>Add URL</span>
        </Button>
      </div>
    </header>
  );
}
