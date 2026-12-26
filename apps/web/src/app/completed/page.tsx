"use client";

import { CheckCircle2 } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { AuthGate } from "@/components/layout/auth-gate";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { DownloadRow } from "@/components/downloads/download-row";
import { useDownloads } from "@/hooks/use-downloads";

export default function CompletedPage() {
  const { data: items = [], isLoading } = useDownloads({
    state: "COMPLETED",
    limit: 200,
    offset: 0,
  });

  return (
    <div>
      <PageHeader title="Completed" />

      <AuthGate>
        {isLoading ? (
          <Card className="p-8 text-center font-mono text-xs text-fg-muted">
            LOADING
          </Card>
        ) : items.length === 0 ? (
          <EmptyState icon={CheckCircle2} title="No completed downloads" />
        ) : (
          <Card>
            {items.map((dl) => (
              <DownloadRow
                key={dl.id}
                download={dl}
                showChecksum
                showOpenActions
                showProgress={false}
                showRemove
              />
            ))}
          </Card>
        )}
      </AuthGate>
    </div>
  );
}
