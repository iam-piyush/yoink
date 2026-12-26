"use client";

import * as React from "react";
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { Download, History as HistoryIcon, Search } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { AuthGate } from "@/components/layout/auth-gate";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EmptyState } from "@/components/ui/empty-state";
import { DownloadTable } from "@/components/downloads/download-table";
import { useDownloads } from "@/hooks/use-downloads";
import { useToast } from "@/components/providers/toast-provider";
import { CATEGORIES } from "@/lib/categories";
import { csvEscape } from "@/lib/utils";
import type { DownloadState } from "@/types/contracts";

type SortKey = "created_desc" | "created_asc" | "size_desc" | "name_asc" | "state_asc";

const ALL_STATES: DownloadState[] = [
  "PENDING",
  "QUEUED",
  "PROBING",
  "DOWNLOADING",
  "PAUSING",
  "PAUSED",
  "ASSEMBLING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
];

function HistoryContent() {
  const searchParams = useSearchParams();
  const initialQuery = searchParams.get("q") ?? "";
  const { toast } = useToast();

  const [query, setQuery] = React.useState(initialQuery);
  const [stateFilter, setStateFilter] = React.useState("");
  const [categoryFilter, setCategoryFilter] = React.useState("");
  const [sortBy, setSortBy] = React.useState<SortKey>("created_desc");

  React.useEffect(() => {
    const q = searchParams.get("q");
    if (q !== null) setQuery(q);
  }, [searchParams]);

  const { data: items = [], isLoading } = useDownloads({
    state: stateFilter || undefined,
    category: categoryFilter || undefined,
    search: query.trim() || undefined,
    limit: 500,
    offset: 0,
  });

  const sortedItems = React.useMemo(() => {
    const list = [...items];
    switch (sortBy) {
      case "created_asc":
        return list.sort(
          (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
        );
      case "size_desc":
        return list.sort(
          (a, b) =>
            (b.total_bytes ?? b.downloaded_bytes) -
            (a.total_bytes ?? a.downloaded_bytes)
        );
      case "name_asc":
        return list.sort((a, b) => a.filename.localeCompare(b.filename));
      case "state_asc":
        return list.sort((a, b) => a.state.localeCompare(b.state));
      case "created_desc":
      default:
        return list.sort(
          (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        );
    }
  }, [items, sortBy]);

  const exportCsv = () => {
    if (sortedItems.length === 0) return;

    const headers = [
      "id",
      "filename",
      "display_url",
      "domain",
      "category",
      "state",
      "priority",
      "downloaded_bytes",
      "total_bytes",
      "checksum_verified",
      "actual_sha256",
      "error_code",
      "source",
      "created_at",
      "completed_at",
    ];

    const rows = sortedItems.map((dl) =>
      [
        dl.id,
        dl.filename,
        dl.display_url,
        dl.domain,
        dl.category,
        dl.state,
        dl.priority,
        dl.downloaded_bytes,
        dl.total_bytes ?? "",
        dl.checksum_verified === null ? "" : String(dl.checksum_verified),
        dl.actual_sha256 ?? "",
        dl.error_code ?? "",
        dl.source,
        dl.created_at,
        dl.completed_at ?? "",
      ]
        .map(csvEscape)
        .join(",")
    );

    const csv = [headers.join(","), ...rows].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `yoink-history-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    toast({ title: `Exported ${sortedItems.length} rows`, tone: "success" });
  };

  const hasFilters = Boolean(query.trim() || stateFilter || categoryFilter);

  return (
    <div>
      <PageHeader
        title="History"
        actions={
          <div className="flex items-center gap-2">
            <span className="font-mono text-[10px] tracking-[0.06em] text-fg-muted tabular-nums">
              {sortedItems.length} RECORDS
            </span>
            <Button
              variant="secondary"
              size="sm"
              onClick={exportCsv}
              disabled={sortedItems.length === 0}
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>CSV</span>
            </Button>
          </div>
        }
      />

      <AuthGate>
        <div className="space-y-4">
          <Card className="p-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-muted"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  placeholder="filter filename or domain..."
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  className="h-8 pl-8 font-mono text-xs"
                  aria-label="Filter download history"
                />
              </div>

              <Select
                compact
                value={stateFilter}
                onChange={(e) => setStateFilter(e.target.value)}
                aria-label="Filter by state"
                className="font-mono text-xs"
              >
                <option value="">ALL STATES</option>
                {ALL_STATES.map((st) => (
                  <option key={st} value={st}>
                    {st}
                  </option>
                ))}
              </Select>

              <Select
                compact
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                aria-label="Filter by category"
                className="font-mono text-xs"
              >
                <option value="">ALL CATEGORIES</option>
                {CATEGORIES.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.label.toUpperCase()}
                  </option>
                ))}
              </Select>

              <Select
                compact
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortKey)}
                aria-label="Sort downloads"
                className="font-mono text-xs"
              >
                <option value="created_desc">NEWEST</option>
                <option value="created_asc">OLDEST</option>
                <option value="size_desc">LARGEST</option>
                <option value="name_asc">NAME A–Z</option>
                <option value="state_asc">STATE A–Z</option>
              </Select>
            </div>
            {hasFilters && (
              <div className="mt-2.5 flex items-center justify-end border-t border-border-subtle pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    setStateFilter("");
                    setCategoryFilter("");
                  }}
                  className="font-mono text-[10px] uppercase tracking-[0.06em] text-fg-muted underline underline-offset-2 hover:text-fg"
                >
                  Clear filters
                </button>
              </div>
            )}
          </Card>

          {isLoading ? (
            <Card className="p-8 text-center font-mono text-xs text-fg-muted">
              LOADING
            </Card>
          ) : sortedItems.length === 0 ? (
            <EmptyState icon={HistoryIcon} title="No matching records" />
          ) : (
            <DownloadTable downloads={sortedItems} />
          )}
        </div>
      </AuthGate>
    </div>
  );
}

export default function HistoryPage() {
  return (
    <Suspense
      fallback={
        <Card className="p-8 text-center font-mono text-xs text-fg-muted">
          LOADING
        </Card>
      }
    >
      <HistoryContent />
    </Suspense>
  );
}
