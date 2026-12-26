"use client";

import Link from "next/link";
import { Copy, FolderOpen, Pause, Play, RefreshCw, Trash2 } from "lucide-react";
import { StatusBadge } from "@/components/downloads/status-badge";
import { ChecksumBadge } from "@/components/downloads/checksum-badge";
import { Button } from "@/components/ui/button";
import { getCategoryMeta } from "@/lib/categories";
import { formatBytes, formatDateTime, formatSpeed } from "@/lib/format";
import { useDownloadActions } from "@/hooks/use-downloads";
import { useToast } from "@/components/providers/toast-provider";
import type { DownloadDTO } from "@/types/contracts";

interface DownloadTableProps {
  downloads: DownloadDTO[];
  onRemove?: (download: DownloadDTO) => void;
}

export function DownloadTable({ downloads, onRemove }: DownloadTableProps) {
  const actions = useDownloadActions();
  const { toast } = useToast();

  const copyUrl = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      toast({ title: "URL copied", tone: "info" });
    } catch {
      toast({ title: "Copy failed", tone: "error" });
    }
  };

  return (
    <div className="overflow-x-auto rounded-[6px] border border-border bg-surface">
      <table className="w-full min-w-[820px] text-left text-xs">
        <thead className="border-b border-border bg-elevated font-mono text-[10px] font-medium uppercase tracking-[0.06em] text-fg-muted">
          <tr>
            <th className="px-4 py-2.5">File</th>
            <th className="px-3 py-2.5">Status</th>
            <th className="px-3 py-2.5">Category</th>
            <th className="px-3 py-2.5 text-right">Size</th>
            <th className="px-3 py-2.5 text-right">Rate</th>
            <th className="px-3 py-2.5">Checksum</th>
            <th className="px-3 py-2.5">Source</th>
            <th className="px-3 py-2.5">Created</th>
            <th className="px-4 py-2.5 text-right">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border-subtle">
          {downloads.map((dl) => {
            const cat = getCategoryMeta(dl.category);
            return (
              <tr key={dl.id} className="transition-colors hover:bg-hover/35">
                <td className="max-w-[260px] px-4 py-2.5">
                  <Link
                    href={`/downloads/${encodeURIComponent(dl.id)}`}
                    className="block truncate font-medium text-fg hover:underline underline-offset-2"
                    title={dl.filename}
                  >
                    {dl.filename}
                  </Link>
                  <div className="truncate font-mono text-[10px] text-fg-muted">
                    {dl.domain}
                  </div>
                </td>
                <td className="px-3 py-2.5 whitespace-nowrap">
                  <StatusBadge state={dl.state} />
                </td>
                <td className="px-3 py-2.5 text-fg-secondary whitespace-nowrap">
                  {cat.label}
                </td>
                <td className="px-3 py-2.5 text-right font-mono text-fg tabular-nums whitespace-nowrap">
                  {dl.total_bytes !== null
                    ? formatBytes(dl.total_bytes)
                    : formatBytes(dl.downloaded_bytes)}
                </td>
                <td className="px-3 py-2.5 text-right font-mono text-fg-secondary tabular-nums whitespace-nowrap">
                  {dl.state === "DOWNLOADING"
                    ? formatSpeed(dl.current_speed_bps)
                    : formatSpeed(dl.avg_speed_bps)}
                </td>
                <td className="px-3 py-2.5 whitespace-nowrap">
                  <ChecksumBadge
                    checksumVerified={dl.checksum_verified}
                    expectedSha256={dl.expected_sha256}
                    checksumSource={dl.checksum_source}
                  />
                </td>
                <td className="px-3 py-2.5 font-mono text-[11px] text-fg-muted whitespace-nowrap">
                  {dl.source}
                </td>
                <td className="px-3 py-2.5 font-mono text-[11px] text-fg-secondary tabular-nums whitespace-nowrap">
                  {formatDateTime(dl.created_at)}
                </td>
                <td className="px-4 py-2.5">
                  <div className="flex items-center justify-end gap-0.5">
                    {(dl.state === "DOWNLOADING" || dl.state === "QUEUED") && (
                      <Button
                        variant="ghost"
                        size="iconSm"
                        title="Pause"
                        aria-label={`Pause ${dl.filename}`}
                        onClick={() => actions.pause.mutate(dl.id)}
                      >
                        <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    )}
                    {dl.state === "PAUSED" && (
                      <Button
                        variant="ghost"
                        size="iconSm"
                        title="Resume"
                        aria-label={`Resume ${dl.filename}`}
                        onClick={() => actions.resume.mutate(dl.id)}
                      >
                        <Play className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    )}
                    {dl.state === "FAILED" && (
                      <Button
                        variant="ghost"
                        size="iconSm"
                        title="Retry"
                        aria-label={`Retry ${dl.filename}`}
                        onClick={() => actions.retry.mutate(dl.id)}
                      >
                        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    )}
                    {dl.state === "COMPLETED" && (
                      <Button
                        variant="ghost"
                        size="iconSm"
                        title="Open folder"
                        aria-label={`Open folder for ${dl.filename}`}
                        onClick={() => actions.openFolder.mutate(dl.id)}
                      >
                        <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="iconSm"
                      title="Copy URL"
                      aria-label={`Copy URL for ${dl.filename}`}
                      onClick={() => void copyUrl(dl.display_url)}
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="iconSm"
                      title="Remove"
                      aria-label={`Remove ${dl.filename}`}
                      onClick={() =>
                        onRemove
                          ? onRemove(dl)
                          : actions.remove.mutate({ id: dl.id, deleteFile: false })
                      }
                      className="hover:text-rose-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
