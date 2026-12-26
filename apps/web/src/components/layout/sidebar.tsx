"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import {
  Activity,
  AlertCircle,
  BarChart3,
  CheckCircle2,
  Chrome,
  Clock,
  FolderKanban,
  History,
  LayoutDashboard,
  Settings,
  Stethoscope,
  X,
} from "lucide-react";
import { useStatistics } from "@/hooks/use-downloads";
import { EASE_OUT_EXPO, SPRING_INDICATOR } from "@/lib/motion";
import { cn } from "@/lib/utils";

interface NavItem {
  href: string;
  label: string;
  icon: typeof LayoutDashboard;
  badgeType?: "active" | "queued" | "completed" | "failed";
}

const NAV_GROUPS: Array<{ label: string; items: NavItem[] }> = [
  {
    label: "CONSOLE",
    items: [
      { href: "/", label: "Overview", icon: LayoutDashboard },
      { href: "/analytics", label: "Analytics", icon: BarChart3 },
    ],
  },
  {
    label: "TRANSFERS",
    items: [
      { href: "/active", label: "Active", icon: Activity, badgeType: "active" },
      { href: "/queued", label: "Queued", icon: Clock, badgeType: "queued" },
      {
        href: "/completed",
        label: "Completed",
        icon: CheckCircle2,
        badgeType: "completed",
      },
      { href: "/failed", label: "Failed", icon: AlertCircle, badgeType: "failed" },
    ],
  },
  {
    label: "LIBRARY",
    items: [
      { href: "/categories", label: "Categories", icon: FolderKanban },
      { href: "/history", label: "History", icon: History },
    ],
  },
  {
    label: "SYSTEM",
    items: [
      { href: "/browser", label: "Browser", icon: Chrome },
      { href: "/settings", label: "Settings", icon: Settings },
      { href: "/diagnostics", label: "Diagnostics", icon: Stethoscope },
    ],
  },
];

interface SidebarProps {
  open: boolean;
  onClose: () => void;
}

function YoinkMark() {
  return (
    <span className="flex h-6 w-6 items-center justify-center rounded-[4px] bg-accent text-accent-fg">
      <svg
        width="16"
        height="16"
        viewBox="0 0 128 128"
        fill="none"
        aria-hidden="true"
      >
        <rect x="52" y="20" width="24" height="24" fill="currentColor" />
        <path d="M24 49 L64 89 L104 49 L91 36 L64 63 L37 36 Z" fill="currentColor" />
        <rect x="24" y="98" width="80" height="13" fill="currentColor" />
      </svg>
    </span>
  );
}

export function Sidebar({ open, onClose }: SidebarProps) {
  const pathname = usePathname();
  const { data: stats } = useStatistics();

  const renderNav = (instanceId: string) => (
    <div className="flex h-full flex-col border-r border-border bg-surface">
      {/* Brand header */}
      <div className="flex h-14 items-center justify-between border-b border-border px-4">
        <Link
          href="/"
          onClick={onClose}
          className="flex items-center gap-2.5 text-fg transition-opacity hover:opacity-85"
        >
          <YoinkMark />
          <span className="text-[13px] font-semibold tracking-[-0.02em]">
            yoink
          </span>
        </Link>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close navigation menu"
          className="rounded-[4px] p-1 text-fg-muted transition-colors hover:bg-hover hover:text-fg lg:hidden"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      {/* Navigation groups */}
      <nav aria-label="Primary navigation" className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
        {NAV_GROUPS.map((group) => (
          <div key={group.label} className="space-y-1">
            <p className="px-2.5 pb-0.5 font-mono text-[10px] font-medium tracking-[0.1em] text-fg-muted">
              {group.label}
            </p>
            <ul className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon;
                const active =
                  item.href === "/"
                    ? pathname === "/"
                    : pathname === item.href || pathname.startsWith(`${item.href}/`);
                const count = (() => {
                  if (!item.badgeType || !stats) return undefined;
                  const c = stats.counts_by_state ?? {};
                  switch (item.badgeType) {
                    case "active":
                      return stats.active_downloads;
                    case "queued":
                      return (c.QUEUED ?? 0) + (c.PENDING ?? 0);
                    case "completed":
                      return c.COMPLETED ?? 0;
                    case "failed":
                      return c.FAILED ?? 0;
                  }
                })();

                return (
                  <li key={item.href} className="relative">
                    <Link
                      href={item.href}
                      onClick={onClose}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "relative flex items-center justify-between gap-2 rounded-[4px] px-2.5 py-1.5 text-[13px] font-medium transition-colors duration-150",
                        active
                          ? "text-accent-fg"
                          : "text-fg-secondary hover:bg-hover/60 hover:text-fg"
                      )}
                    >
                      {active && (
                        <motion.span
                          layoutId={`${instanceId}-active-pill`}
                          transition={SPRING_INDICATOR}
                          className="absolute inset-0 rounded-[4px] bg-accent"
                          aria-hidden="true"
                        />
                      )}
                      <span className="relative z-10 flex items-center gap-2.5 truncate">
                        <Icon
                          className={cn(
                            "h-3.5 w-3.5 shrink-0",
                            active ? "text-accent-fg" : "text-fg-muted"
                          )}
                          aria-hidden="true"
                        />
                        <span className="truncate">{item.label}</span>
                      </span>
                      {count !== undefined && count > 0 && (
                        <span
                          className={cn(
                            "relative z-10 font-mono text-[10px] leading-none tabular-nums",
                            active
                              ? "text-accent-fg/80"
                              : item.badgeType === "failed"
                                ? "text-rose-500"
                                : "text-fg-muted"
                          )}
                        >
                          {count}
                        </span>
                      )}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>
    </div>
  );

  return (
    <>
      <aside className="hidden lg:fixed lg:inset-y-0 lg:left-0 lg:z-30 lg:block lg:w-56">
        {renderNav("desktop-nav")}
      </aside>

      <AnimatePresence>
        {open && (
          <div className="fixed inset-0 z-40 lg:hidden" role="presentation">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              className="fixed inset-0 bg-black/75 backdrop-blur-[2px]"
              onClick={onClose}
              aria-hidden="true"
            />
            <motion.aside
              initial={{ x: -232 }}
              animate={{ x: 0 }}
              exit={{ x: -232 }}
              transition={{ duration: 0.22, ease: EASE_OUT_EXPO }}
              className="fixed inset-y-0 left-0 z-50 w-56"
            >
              {renderNav("mobile-nav")}
            </motion.aside>
          </div>
        )}
      </AnimatePresence>
    </>
  );
}
