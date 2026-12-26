"use client";

import Link from "next/link";
import {
  Copy,
  ExternalLink,
  FolderOpen,
  Pause,
  Play,
  RotateCcw,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { StatusBadge } from "@/components/downloads/status-badge";
import { ChecksumBadge } from "@/components/downloads/checksum-badge";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { getCategoryMeta } from "@/lib/categories";
import {
  computeProgressPercent,
  formatBytes,
  formatEta,
  formatPercent,
  formatSpeed,
} from "@/lib/format";
import { useDownloadActions } from "@/hooks/use-downloads";
import { useToast } from "@/components/providers/toast-provider";
import type { DownloadDTO } from "@/types/contracts";

export interface DownloadRowProps {
  download: DownloadDTO;
  showChecksum?: boolean;
  showError?: boolean;
  showOpenActions?: boolean;
  showProgress?: boolean;
  showPriority?: boolean;
  showRemove?: boolean;
  onRemove?: (download: DownloadDTO) => void;
}

export function DownloadRow({
  download,
  showChecksum = false,
  showError = false,
  showOpenActions = false,
  showProgress = true,
  showPriority = false,
  showRemove = false,
  onRemove,
}: DownloadRowProps) {
  const actions = useDownloadActions();
  const { toast } = useToast();
  const cat = getCategoryMeta(download.category);
  const CatIcon = cat.icon;

  const progress = computeProgressPercent(download);
  const isTransferring =
    download.state === "DOWNLOADING" ||
    download.state === "PROBING" ||
    download.state === "ASSEMBLING";
  const canPause =
    download.state === "DOWNLOADING" ||
    download.state === "PROBING" ||
    download.state === "QUEUED" ||
    download.state === "PENDING";
  const canResume = download.state === "PAUSED";
  const canCancel =
    download.state !== "COMPLETED" && download.state !== "CANCELLED";
  const canRetry = download.state === "FAILED";

  const copyUrl = async () => {
    try {
      await navigator.clipboard.writeText(download.display_url);
      toast({ title: "URL copied", tone: "info" });
    } catch {
      toast({ title: "Copy failed", tone: "error" });
    }
  };

  const progressTone =
    download.state === "FAILED"
      ? "rose"
      : download.state === "PAUSED" || download.state === "QUEUED"
        ? "amber"
        : "accent";

  return (
    <div className="group flex flex-col gap-2.5 border-b border-border-subtle px-4 py-3 transition-colors duration-100 last:border-b-0 hover:bg-hover/35">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[3px] border border-border bg-elevated text-fg-muted">
            <CatIcon className="h-3.5 w-3.5" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <Link
                href={`/downloads/${encodeURIComponent(download.id)}`}
                className="truncate text-[13px] font-medium text-fg transition-colors hover:underline underline-offset-2"
                title={download.filename}
              >
                {download.filename}
              </Link>
              <StatusBadge state={download.state} />
              {showChecksum && (
                <ChecksumBadge
                  checksumVerified={download.checksum_verified}
                  expectedSha256={download.expected_sha256}
                  checksumSource={download.checksum_source}
                />
              )}
              {showPriority && (
                <span className="rounded-[3px] border border-border bg-input px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary tabular-nums">
                  P{download.priority}
                </span>
              )}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[11px] text-fg-muted tabular-nums">
              <span className="truncate">{download.domain}</span>
              <span>·</span>
              <span>
                {formatBytes(download.downloaded_bytes)}
                {download.total_bytes !== null
                  ? ` / ${formatBytes(download.total_bytes)}`
                  : ""}
              </span>
              {download.supports_range === true && (
                <>
                  <span>·</span>
                  <Link
                    href={`/downloads/${encodeURIComponent(download.id)}`}
                    className="text-fg-secondary transition-colors hover:text-fg"
                  >
                    {download.active_connections > 0
                      ? `${download.active_connections} seg`
                      : `${download.max_connections} max`}
                  </Link>
                </>
              )}
            </div>
            {showError && download.error_message && (
              <div className="mt-1.5 flex flex-wrap items-center gap-2 rounded-[3px] border border-rose-500/25 bg-rose-500/10 px-2.5 py-1 text-xs text-rose-600 dark:text-rose-400">
                {download.error_code && (
                  <code className="font-mono text-[10px] font-semibold">
                    {download.error_code}
                  </code>
                )}
                <span className="break-words">{download.error_message}</span>
              </div>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-3">
          {isTransferring && (
            <div className="flex items-center gap-4 text-right font-mono text-xs tabular-nums">
              <div>
                <div className="font-medium text-fg">
                  {formatSpeed(download.current_speed_bps)}
                </div>
                <div className="text-[10px] text-fg-muted">
                  avg {formatSpeed(download.avg_speed_bps)}
                </div>
              </div>
              <div className="min-w-[52px]">
                <div className="font-medium text-fg">
                  {formatEta(download.eta_seconds)}
                </div>
                <div className="text-[10px] text-fg-muted">
                  {progress !== null ? formatPercent(progress, 1) : "—"}
                </div>
              </div>
            </div>
          )}

          <div className="flex items-center gap-0.5">
            {canPause && (
              <Button
                variant="ghost"
                size="iconSm"
                title="Pause"
                aria-label={`Pause ${download.filename}`}
                onClick={() => actions.pause.mutate(download.id)}
                disabled={actions.pause.isPending}
              >
                <Pause className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            )}
            {canResume && (
              <Button
                variant="ghost"
                size="iconSm"
                title="Resume"
                aria-label={`Resume ${download.filename}`}
                onClick={() => actions.resume.mutate(download.id)}
                disabled={actions.resume.isPending}
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            )}
            {canRetry && (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => actions.retry.mutate(download.id)}
                  disabled={actions.retry.isPending}
                >
                  <RefreshCw className="h-3 w-3" aria-hidden="true" />
                  <span>Retry</span>
                </Button>
                <Button
                  variant="ghost"
                  size="iconSm"
                  title="Restart"
                  aria-label={`Restart ${download.filename}`}
                  onClick={() => actions.restart.mutate(download.id)}
                  disabled={actions.restart.isPending}
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </>
            )}
            {showOpenActions && download.state === "COMPLETED" && (
              <>
                <Button
                  variant="ghost"
                  size="iconSm"
                  title="Open file"
                  aria-label={`Open ${download.filename}`}
                  onClick={() => actions.openFile.mutate(download.id)}
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
                <Button
                  variant="ghost"
                  size="iconSm"
                  title="Open folder"
                  aria-label={`Open folder for ${download.filename}`}
                  onClick={() => actions.openFolder.mutate(download.id)}
                >
                  <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              </>
            )}
            <Button
              variant="ghost"
              size="iconSm"
              title="Copy URL"
              aria-label={`Copy URL for ${download.filename}`}
              onClick={() => void copyUrl()}
            >
              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
            {canCancel && (
              <Button
                variant="ghost"
                size="iconSm"
                title="Cancel"
                aria-label={`Cancel ${download.filename}`}
                onClick={() => actions.cancel.mutate(download.id)}
                disabled={actions.cancel.isPending}
                className="hover:text-rose-500"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            )}
            {showRemove && (
              <Button
                variant="ghost"
                size="iconSm"
                title="Remove"
                aria-label={`Remove ${download.filename}`}
                onClick={() =>
                  onRemove
                    ? onRemove(download)
                    : actions.remove.mutate({ id: download.id, deleteFile: false })
                }
                disabled={actions.remove.isPending}
                className="hover:text-rose-500"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>
      </div>

      {showProgress && download.state !== "COMPLETED" && download.state !== "CANCELLED" && (
        <div className="pl-10">
          <Progress
            value={progress}
            indeterminate={isTransferring && progress === null}
            shimmer={isTransferring}
            tone={progressTone}
            aria-label={`${download.filename} progress`}
          />
        </div>
      )}
    </div>
  );
}
