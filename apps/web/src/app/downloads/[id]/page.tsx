"use client";

import * as React from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { motion } from "framer-motion";
import {
  ArrowLeft,
  Copy,
  ExternalLink,
  FolderOpen,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Shield,
  Trash2,
  X,
} from "lucide-react";
import { AuthGate } from "@/components/layout/auth-gate";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Select } from "@/components/ui/select";
import { EmptyState } from "@/components/ui/empty-state";
import { StatusBadge } from "@/components/downloads/status-badge";
import { ChecksumBadge } from "@/components/downloads/checksum-badge";
import { SegmentMap } from "@/components/downloads/segment-map";
import { useDownloadActions, useDownloadDetail } from "@/hooks/use-downloads";
import { useToast } from "@/components/providers/toast-provider";
import { getCategoryMeta } from "@/lib/categories";
import { SPRING_INDICATOR } from "@/lib/motion";
import {
  computeProgressPercent,
  formatBytes,
  formatDateTime,
  formatEta,
  formatPercent,
  formatSpeed,
} from "@/lib/format";

function MetaRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
}) {
  return (
    <div className="flex flex-col gap-0.5 border-b border-border-subtle py-2 last:border-b-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <dt className="shrink-0 font-mono text-[10px] uppercase tracking-[0.06em] text-fg-muted">
        {label}
      </dt>
      <dd
        className={`break-all text-xs text-fg sm:text-right ${
          mono ? "font-mono tabular-nums" : ""
        }`}
      >
        {value}
      </dd>
    </div>
  );
}

export default function DownloadDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const id = typeof params?.id === "string" ? decodeURIComponent(params.id) : "";
  const { data: dl, isLoading, error } = useDownloadDetail(id);
  const actions = useDownloadActions();
  const { toast } = useToast();

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast({ title: `${label} copied`, tone: "info" });
    } catch {
      toast({ title: "Copy failed", tone: "error" });
    }
  };

  return (
    <div>
      <div className="mb-4">
        <Link
          href="/history"
          className="inline-flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.06em] text-fg-muted transition-colors hover:text-fg"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Back</span>
        </Link>
      </div>

      <AuthGate>
        {isLoading ? (
          <Card className="p-8 text-center font-mono text-xs text-fg-muted">
            LOADING
          </Card>
        ) : error || !dl ? (
          <EmptyState
            icon={Shield}
            title="Not found"
            action={
              <Button variant="secondary" size="sm" onClick={() => router.push("/")}>
                Overview
              </Button>
            }
          />
        ) : (() => {
          const progress = computeProgressPercent(dl);
          const cat = getCategoryMeta(dl.category);
          const isTransferring =
            dl.state === "DOWNLOADING" ||
            dl.state === "PROBING" ||
            dl.state === "ASSEMBLING";
          const canPause =
            dl.state === "DOWNLOADING" ||
            dl.state === "PROBING" ||
            dl.state === "QUEUED" ||
            dl.state === "PENDING";
          const canResume = dl.state === "PAUSED";
          const canCancel = dl.state !== "COMPLETED" && dl.state !== "CANCELLED";
          const events = [...(dl.events ?? [])].sort(
            (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
          );

          return (
            <div className="space-y-4">
              <Card className="panel-frame">
                <CardContent className="space-y-4 p-5">
                  <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h1 className="break-all text-base font-semibold tracking-tight text-fg">
                          {dl.filename}
                        </h1>
                        <StatusBadge state={dl.state} />
                        <ChecksumBadge
                          checksumVerified={dl.checksum_verified}
                          expectedSha256={dl.expected_sha256}
                          checksumSource={dl.checksum_source}
                        />
                      </div>
                      <div className="flex items-center gap-2 text-xs text-fg-muted">
                        <code className="truncate font-mono text-[11px]">
                          {dl.display_url}
                        </code>
                        <button
                          type="button"
                          onClick={() => void copyText("URL", dl.display_url)}
                          aria-label="Copy URL"
                          className="shrink-0 rounded-[3px] p-1 text-fg-muted hover:bg-hover hover:text-fg"
                        >
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {canPause && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => actions.pause.mutate(dl.id)}
                          disabled={actions.pause.isPending}
                        >
                          <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Pause</span>
                        </Button>
                      )}
                      {canResume && (
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => actions.resume.mutate(dl.id)}
                          disabled={actions.resume.isPending}
                        >
                          <Play className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Resume</span>
                        </Button>
                      )}
                      {dl.state === "FAILED" && (
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => actions.retry.mutate(dl.id)}
                          disabled={actions.retry.isPending}
                        >
                          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Retry</span>
                        </Button>
                      )}
                      {(dl.state === "FAILED" || dl.state === "CANCELLED") && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => actions.restart.mutate(dl.id)}
                          disabled={actions.restart.isPending}
                        >
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Restart</span>
                        </Button>
                      )}
                      {dl.state === "COMPLETED" && (
                        <>
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() => actions.openFile.mutate(dl.id)}
                          >
                            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Open</span>
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => actions.openFolder.mutate(dl.id)}
                          >
                            <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Folder</span>
                          </Button>
                        </>
                      )}
                      {canCancel && (
                        <Button
                          variant="danger"
                          size="sm"
                          onClick={() => actions.cancel.mutate(dl.id)}
                          disabled={actions.cancel.isPending}
                        >
                          <X className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Cancel</span>
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          actions.remove.mutate(
                            { id: dl.id, deleteFile: false },
                            { onSuccess: () => router.push("/history") }
                          );
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Remove</span>
                      </Button>
                    </div>
                  </div>

                  <div className="space-y-2 border-t border-border pt-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs tabular-nums">
                      <span className="text-fg">
                        {formatBytes(dl.downloaded_bytes)}
                        {dl.total_bytes !== null
                          ? ` / ${formatBytes(dl.total_bytes)}`
                          : ""}
                        {progress !== null ? ` · ${formatPercent(progress, 2)}` : ""}
                      </span>
                      <span className="text-fg-secondary">
                        {isTransferring
                          ? `${formatSpeed(dl.current_speed_bps)} · ETA ${formatEta(dl.eta_seconds)} · ${dl.active_connections} conn`
                          : `avg ${formatSpeed(dl.avg_speed_bps)}`}
                      </span>
                    </div>
                    <Progress
                      value={progress}
                      indeterminate={isTransferring && progress === null}
                      shimmer={isTransferring}
                      size="md"
                      tone={dl.state === "FAILED" ? "rose" : "accent"}
                      aria-label="Progress"
                    />
                  </div>

                  {dl.error_message && (
                    <div className="rounded-[4px] border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-500">
                      <div className="flex flex-wrap items-center gap-2 font-mono">
                        {dl.error_code && (
                          <code className="font-semibold">{dl.error_code}</code>
                        )}
                        <Badge variant={dl.retryable ? "neutral" : "rose"}>
                          {dl.retryable ? "RETRYABLE" : "TERMINAL"}
                        </Badge>
                      </div>
                      <p className="mt-1 break-words">{dl.error_message}</p>
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="border-b border-border pb-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <CardTitle>Segments</CardTitle>
                    {dl.supports_range === true &&
                      dl.state !== "COMPLETED" &&
                      dl.state !== "CANCELLED" && (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-[10px] uppercase tracking-[0.06em] text-fg-muted">
                            CONN
                          </span>
                          <div
                            className="inline-flex items-center rounded-[4px] border border-border bg-input p-0.5"
                            role="group"
                            aria-label="Connections"
                          >
                            <button
                              type="button"
                              className="relative h-6 rounded-[3px] px-2 font-mono text-[10px] uppercase tracking-[0.04em] text-fg-secondary transition-colors hover:text-fg disabled:opacity-45"
                              disabled={actions.setConnections.isPending}
                              onClick={() =>
                                actions.setConnections.mutate({
                                  id: dl.id,
                                  maxConnections: Math.max(4, Math.min(64, dl.max_connections)),
                                  autoTune: true,
                                })
                              }
                            >
                              Auto
                            </button>
                            {[4, 8, 16, 32, 64].map((count) => {
                              const active = dl.max_connections === count;
                              return (
                                <button
                                  key={count}
                                  type="button"
                                  aria-pressed={active}
                                  className={`relative h-6 rounded-[3px] px-2.5 font-mono text-[11px] tabular-nums transition-colors disabled:opacity-45 ${
                                    active
                                      ? "font-medium text-accent-fg"
                                      : "text-fg-secondary hover:text-fg"
                                  }`}
                                  disabled={actions.setConnections.isPending}
                                  onClick={() =>
                                    actions.setConnections.mutate({
                                      id: dl.id,
                                      maxConnections: count,
                                      autoTune: false,
                                    })
                                  }
                                >
                                  {active && (
                                    <motion.span
                                      layoutId="conn-active"
                                      transition={SPRING_INDICATOR}
                                      className="absolute inset-0 rounded-[3px] bg-accent"
                                      aria-hidden="true"
                                    />
                                  )}
                                  <span className="relative z-10">{count}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                  </div>
                </CardHeader>
                <CardContent className="pt-4">
                  <SegmentMap
                    segments={dl.segments ?? []}
                    totalBytes={dl.total_bytes}
                  />
                </CardContent>
              </Card>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <Card>
                  <CardHeader className="border-b border-border pb-3">
                    <CardTitle>Metadata</CardTitle>
                  </CardHeader>
                  <CardContent className="pt-2">
                    <dl>
                      <MetaRow label="ID" value={dl.id} mono />
                      <MetaRow label="Domain" value={dl.domain} mono />
                      <MetaRow label="Category" value={cat.label} />
                      <MetaRow label="Source" value={dl.source} mono />
                      <MetaRow label="Type" value={dl.content_type ?? "—"} mono />
                      <MetaRow
                        label="Range"
                        value={
                          dl.supports_range === true
                            ? "HTTP 206"
                            : dl.supports_range === false
                              ? "Single-stream"
                              : "—"
                        }
                        mono
                      />
                      <MetaRow label="ETag" value={dl.etag ?? "—"} mono />
                      <MetaRow label="Modified" value={dl.last_modified ?? "—"} mono />
                      <MetaRow
                        label="Priority"
                        value={
                          <div className="inline-flex w-20">
                            <Select
                              compact
                              value={String(dl.priority)}
                              onChange={(e) =>
                                actions.setPriority.mutate({
                                  id: dl.id,
                                  priority: Number(e.target.value),
                                })
                              }
                              aria-label="Priority"
                              className="font-mono"
                            >
                              {[10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((p) => (
                                <option key={p} value={String(p)}>
                                  P{p}
                                </option>
                              ))}
                            </Select>
                          </div>
                        }
                      />
                      <MetaRow
                        label="Conn"
                        value={`${dl.active_connections} / ${dl.max_connections}`}
                        mono
                      />
                      <MetaRow
                        label="Limit"
                        value={
                          dl.speed_limit_bps && dl.speed_limit_bps > 0
                            ? formatSpeed(dl.speed_limit_bps)
                            : "Unlimited"
                        }
                        mono
                      />
                      <MetaRow label="Conflict" value={dl.conflict_policy} mono />
                      <MetaRow label="Dir" value={dl.target_dir} mono />
                      <MetaRow label="Path" value={dl.final_path ?? "—"} mono />
                      <MetaRow
                        label="Headers"
                        value={dl.header_names.length > 0 ? dl.header_names.join(", ") : "—"}
                        mono
                      />
                      <MetaRow label="Created" value={formatDateTime(dl.created_at)} mono />
                      <MetaRow label="Started" value={formatDateTime(dl.started_at)} mono />
                      <MetaRow label="Completed" value={formatDateTime(dl.completed_at)} mono />
                    </dl>
                  </CardContent>
                </Card>

                <div className="flex flex-col gap-4">
                  <Card>
                    <CardHeader className="border-b border-border pb-3">
                      <div className="flex items-center justify-between gap-2">
                        <CardTitle>SHA-256</CardTitle>
                        <ChecksumBadge
                          checksumVerified={dl.checksum_verified}
                          expectedSha256={dl.expected_sha256}
                          checksumSource={dl.checksum_source}
                        />
                      </div>
                    </CardHeader>
                    <CardContent className="space-y-3 pt-4 text-xs">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between font-mono text-[10px] uppercase tracking-[0.06em] text-fg-muted">
                          <span>Expected</span>
                          {dl.expected_sha256 && (
                            <button
                              type="button"
                              onClick={() => void copyText("SHA-256", dl.expected_sha256!)}
                              className="text-fg-secondary hover:text-fg"
                            >
                              Copy
                            </button>
                          )}
                        </div>
                        <code className="block break-all rounded-[4px] border border-border bg-input px-2.5 py-2 font-mono text-[11px] text-fg">
                          {dl.expected_sha256 ?? "—"}
                        </code>
                      </div>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between font-mono text-[10px] uppercase tracking-[0.06em] text-fg-muted">
                          <span>Actual</span>
                          {dl.actual_sha256 && (
                            <button
                              type="button"
                              onClick={() => void copyText("SHA-256", dl.actual_sha256!)}
                              className="text-fg-secondary hover:text-fg"
                            >
                              Copy
                            </button>
                          )}
                        </div>
                        <code className="block break-all rounded-[4px] border border-border bg-input px-2.5 py-2 font-mono text-[11px] text-fg">
                          {dl.actual_sha256 ?? "—"}
                        </code>
                      </div>
                    </CardContent>
                  </Card>

                  <Card className="flex-1">
                    <CardHeader className="border-b border-border pb-3">
                      <CardTitle>Events</CardTitle>
                    </CardHeader>
                    <CardContent className="pt-4">
                      {events.length === 0 ? (
                        <p className="font-mono text-xs text-fg-muted">NONE</p>
                      ) : (
                        <ol className="relative ml-1.5 space-y-3 border-l border-border pl-4">
                          {events.map((evt) => (
                            <li key={evt.id} className="relative">
                              <span
                                className="absolute -left-[20px] top-1.5 h-1.5 w-1.5 rounded-[1px] bg-fg"
                                aria-hidden="true"
                              />
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <code className="font-mono text-[10px] font-medium uppercase tracking-[0.04em] text-fg">
                                  {evt.event_type}
                                </code>
                                <span className="font-mono text-[10px] text-fg-muted tabular-nums">
                                  {formatDateTime(evt.created_at)}
                                </span>
                              </div>
                              <p className="mt-0.5 text-xs text-fg-secondary break-words">
                                {evt.message}
                              </p>
                            </li>
                          ))}
                        </ol>
                      )}
                    </CardContent>
                  </Card>
                </div>
              </div>
            </div>
          );
        })()}
      </AuthGate>
    </div>
  );
}
