"use client";

import * as React from "react";
import { AlertCircle } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { AuthGate } from "@/components/layout/auth-gate";
import { Card } from "@/components/ui/card";
import { Tabs } from "@/components/ui/tabs";
import { EmptyState } from "@/components/ui/empty-state";
import { DownloadRow } from "@/components/downloads/download-row";
import { Badge } from "@/components/ui/badge";
import { useDownloads, useStatistics } from "@/hooks/use-downloads";

export default function FailedPage() {
  const [tab, setTab] = React.useState<"FAILED" | "CANCELLED">("FAILED");
  const { data: stats } = useStatistics();
  const { data: items = [], isLoading } = useDownloads({
    state: tab,
    limit: 200,
    offset: 0,
  });

  const counts = stats?.counts_by_state ?? {};

  return (
    <div>
      <PageHeader
        title="Failed"
        actions={
          <Tabs
            value={tab}
            onChange={setTab}
            options={[
              { value: "FAILED", label: "Failed", count: counts.FAILED },
              {
                value: "CANCELLED",
                label: "Cancelled",
                count: counts.CANCELLED,
              },
            ]}
          />
        }
      />

      <AuthGate>
        {isLoading ? (
          <Card className="p-8 text-center font-mono text-xs text-fg-muted">
            LOADING
          </Card>
        ) : items.length === 0 ? (
          <EmptyState
            icon={AlertCircle}
            title={tab === "FAILED" ? "No failed downloads" : "No cancelled downloads"}
          />
        ) : (
          <Card>
            {items.map((dl) => (
              <div
                key={dl.id}
                className="border-b border-border-subtle last:border-b-0"
              >
                {tab === "FAILED" && (
                  <div className="flex items-center gap-2 px-4 pt-3 -mb-1">
                    <Badge variant={dl.retryable ? "neutral" : "rose"}>
                      {dl.retryable ? "RETRYABLE" : "TERMINAL"}
                    </Badge>
                    <span className="font-mono text-[10px] text-fg-muted tabular-nums">
                      {dl.retry_count}/{dl.max_retries}
                    </span>
                  </div>
                )}
                <DownloadRow
                  download={dl}
                  showError
                  showProgress={false}
                  showRemove
                />
              </div>
            ))}
          </Card>
        )}
      </AuthGate>
    </div>
  );
}
