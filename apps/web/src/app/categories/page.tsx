"use client";

import * as React from "react";
import { FolderCog, FolderKanban, Save } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { AuthGate } from "@/components/layout/auth-gate";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { EmptyState } from "@/components/ui/empty-state";
import { DownloadRow } from "@/components/downloads/download-row";
import {
  useDownloads,
  useSettings,
  useStatistics,
  useUpdateSettings,
} from "@/hooks/use-downloads";
import { CATEGORIES, normalizeCategoryStats } from "@/lib/categories";
import { formatBytes } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { DownloadCategory } from "@/types/contracts";

export default function CategoriesPage() {
  const [selected, setSelected] = React.useState<DownloadCategory>("documents");
  const { data: stats } = useStatistics();
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();
  const { data: items = [], isLoading: dlLoading } = useDownloads({
    category: selected,
    limit: 100,
    offset: 0,
  });

  const [dirDrafts, setDirDrafts] = React.useState<Record<string, string>>({});
  const [showDirConfig, setShowDirConfig] = React.useState(false);

  React.useEffect(() => {
    if (settings?.custom_category_dirs && typeof settings.custom_category_dirs === "object") {
      setDirDrafts(settings.custom_category_dirs);
    }
  }, [settings]);

  const catStats = React.useMemo(
    () => normalizeCategoryStats(stats?.categories),
    [stats]
  );

  const selectedMeta = CATEGORIES.find((c) => c.id === selected) ?? CATEGORIES[0]!;

  const handleSaveDirs = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned: Record<string, string> = {};
    for (const cat of CATEGORIES) {
      const val = dirDrafts[cat.id]?.trim();
      if (val) cleaned[cat.id] = val;
    }
    updateSettings.mutate({ custom_category_dirs: cleaned });
  };

  return (
    <div>
      <PageHeader
        title="Categories"
        actions={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setShowDirConfig((v) => !v)}
          >
            <FolderCog className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{showDirConfig ? "Hide Paths" : "Paths"}</span>
          </Button>
        }
      />

      <AuthGate>
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 xl:grid-cols-7">
            {CATEGORIES.map((cat) => {
              const Icon = cat.icon;
              const stat = catStats.find((s) => s.category === cat.id);
              const active = selected === cat.id;

              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setSelected(cat.id)}
                  className={cn(
                    "flex flex-col items-start rounded-[4px] border p-3 text-left transition-colors duration-150",
                    active
                      ? "border-accent bg-accent text-accent-fg"
                      : "border-border bg-surface text-fg hover:border-border-strong"
                  )}
                >
                  <div className="flex w-full items-center justify-between">
                    <Icon
                      className={cn(
                        "h-3.5 w-3.5",
                        active ? "text-accent-fg" : "text-fg-muted"
                      )}
                      aria-hidden="true"
                    />
                    <span
                      className={cn(
                        "font-mono text-[10px] tabular-nums",
                        active ? "text-accent-fg/80" : "text-fg-muted"
                      )}
                    >
                      {stat?.count ?? 0}
                    </span>
                  </div>
                  <div className="mt-2.5 font-mono text-[11px] font-medium uppercase tracking-[0.04em]">
                    {cat.label}
                  </div>
                  <div
                    className={cn(
                      "mt-0.5 font-mono text-[10px] tabular-nums",
                      active ? "text-accent-fg/75" : "text-fg-muted"
                    )}
                  >
                    {formatBytes(stat?.total_bytes ?? 0)}
                  </div>
                </button>
              );
            })}
          </div>

          {showDirConfig && (
            <Card>
              <CardHeader className="border-b border-border pb-3">
                <CardTitle>Custom Paths</CardTitle>
              </CardHeader>
              <CardContent className="pt-4">
                <form onSubmit={handleSaveDirs} className="space-y-3">
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {CATEGORIES.map((cat) => (
                      <div key={cat.id} className="space-y-1.5">
                        <Label htmlFor={`catdir-${cat.id}`}>{cat.label}</Label>
                        <Input
                          id={`catdir-${cat.id}`}
                          placeholder={`default/${cat.id}`}
                          value={dirDrafts[cat.id] ?? ""}
                          onChange={(e) =>
                            setDirDrafts((prev) => ({
                              ...prev,
                              [cat.id]: e.target.value,
                            }))
                          }
                          className="h-8 font-mono text-xs"
                        />
                      </div>
                    ))}
                  </div>
                  <div className="flex justify-end border-t border-border pt-3">
                    <Button
                      type="submit"
                      variant="primary"
                      size="sm"
                      disabled={updateSettings.isPending}
                    >
                      <Save className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{updateSettings.isPending ? "Saving..." : "Save"}</span>
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader className="border-b border-border pb-3">
              <div className="flex items-center justify-between gap-2">
                <CardTitle>{selectedMeta.label}</CardTitle>
                <span className="font-mono text-[10px] text-fg-muted tabular-nums">
                  {items.length}
                </span>
              </div>
            </CardHeader>
            {dlLoading ? (
              <div className="p-6 text-center font-mono text-xs text-fg-muted">
                LOADING
              </div>
            ) : items.length === 0 ? (
              <div className="p-4">
                <EmptyState
                  icon={FolderKanban}
                  title={`No ${selectedMeta.label.toLowerCase()}`}
                />
              </div>
            ) : (
              <div>
                {items.map((dl) => (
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
        </div>
      </AuthGate>
    </div>
  );
}
