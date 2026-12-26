"use client";

import { AlertTriangle, RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { AuthGate } from "@/components/layout/auth-gate";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useDiagnostics } from "@/hooks/use-downloads";
import { useYoink } from "@/components/providers/yoink-provider";
import { formatBytes } from "@/lib/format";
import { API_BASE_URL, WS_EVENTS_URL } from "@/lib/api";
import type { DiagnosticsDirectoryInfo } from "@/types/contracts";

function CheckBadge({
  ok,
  trueLabel = "OK",
  falseLabel = "ERR",
}: {
  ok: boolean;
  trueLabel?: string;
  falseLabel?: string;
}) {
  return (
    <Badge variant={ok ? "emerald" : "rose"}>
      <span
        className={`h-1.5 w-1.5 rounded-full ${ok ? "bg-emerald-500" : "bg-rose-500"}`}
        aria-hidden="true"
      />
      <span>{ok ? trueLabel : falseLabel}</span>
    </Badge>
  );
}

function DirectoryCardRow({
  label,
  info,
}: {
  label: string;
  info: DiagnosticsDirectoryInfo;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-2.5">
      <div className="space-y-0.5">
        <div className="text-xs font-medium text-fg">{label}</div>
        <div className="font-mono text-[11px] text-fg-muted tabular-nums">
          {info.mode ?? "—"} · {formatBytes(info.free_bytes)} free
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <CheckBadge ok={info.exists} trueLabel="EXISTS" falseLabel="MISSING" />
        <CheckBadge ok={info.writable} trueLabel="RW" falseLabel="RO" />
      </div>
    </div>
  );
}

export default function DiagnosticsPage() {
  const { wsStatus, backendOnline } = useYoink();
  const { data: diag, isLoading, refetch, isFetching } = useDiagnostics();

  const tokenPermsOk =
    diag?.auth_token?.mode === null || diag?.auth_token?.mode === "0o600";
  const dbOk =
    Boolean(diag?.database?.exists) &&
    (diag?.database?.journal_mode ?? "").toLowerCase() === "wal";

  return (
    <div>
      <PageHeader
        title="Diagnostics"
        actions={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void refetch()}
            disabled={isFetching}
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            <span>Refresh</span>
          </Button>
        }
      />

      <AuthGate>
        {isLoading ? (
          <Card className="p-8 text-center font-mono text-xs text-fg-muted">
            LOADING
          </Card>
        ) : !diag ? (
          <Card className="p-8 text-center font-mono text-xs text-fg-muted">
            UNAVAILABLE
          </Card>
        ) : (
          <div className="space-y-4">
            {diag.warnings.length > 0 && (
              <Card className="border-rose-500/30 bg-rose-500/5">
                <CardHeader className="pb-2">
                  <CardTitle className="flex items-center gap-2 text-rose-500">
                    <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Warnings ({diag.warnings.length})</span>
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <ul className="list-disc space-y-1 pl-4 font-mono text-[11px] text-fg-secondary">
                    {diag.warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                </CardContent>
              </Card>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Card>
                <CardContent className="flex items-center justify-between gap-2 p-4">
                  <div>
                    <div className="font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted">
                      SQLite
                    </div>
                    <div className="mt-1 font-mono text-xs text-fg">
                      {diag.database.journal_mode} ({diag.database.mode ?? "—"})
                    </div>
                  </div>
                  <CheckBadge ok={dbOk} trueLabel="WAL" falseLabel="CHK" />
                </CardContent>
              </Card>
              <Card>
                <CardContent className="flex items-center justify-between gap-2 p-4">
                  <div>
                    <div className="font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted">
                      Token
                    </div>
                    <div className="mt-1 font-mono text-xs text-fg">
                      {diag.auth_token.mode ?? "—"}
                    </div>
                  </div>
                  <CheckBadge
                    ok={
                      diag.auth_token.present &&
                      tokenPermsOk &&
                      !diag.auth_token.is_symlink
                    }
                    trueLabel="0600"
                    falseLabel="ERR"
                  />
                </CardContent>
              </Card>
              <Card>
                <CardContent className="flex items-center justify-between gap-2 p-4">
                  <div>
                    <div className="font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted">
                      Bind
                    </div>
                    <div className="mt-1 font-mono text-xs text-fg tabular-nums">
                      {diag.bind_host}:{diag.bind_port}
                    </div>
                  </div>
                  <CheckBadge ok={diag.loopback_only} trueLabel="LOCAL" falseLabel="OPEN" />
                </CardContent>
              </Card>
              <Card>
                <CardContent className="flex items-center justify-between gap-2 p-4">
                  <div>
                    <div className="font-mono text-[10px] uppercase tracking-[0.08em] text-fg-muted">
                      Socket
                    </div>
                    <div className="mt-1 font-mono text-xs uppercase text-fg">{wsStatus}</div>
                  </div>
                  <CheckBadge
                    ok={backendOnline && wsStatus === "connected"}
                    trueLabel="LIVE"
                    falseLabel={backendOnline ? "HTTP" : "OFF"}
                  />
                </CardContent>
              </Card>
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <Card>
                <CardHeader className="border-b border-border pb-3">
                  <CardTitle>Runtime</CardTitle>
                </CardHeader>
                <CardContent className="pt-2">
                  <dl className="divide-y divide-border-subtle text-xs">
                    {[
                      ["VERSION", diag.version],
                      ["API", diag.api_version],
                      ["PYTHON", diag.python_version],
                      ["PLATFORM", diag.platform],
                      ["PRIVATE_NET", String(diag.allow_private_network)],
                      ["EXT_ID", diag.extension_id_configured ? "configured" : "missing"],
                      ["BROWSER", diag.browser_connected ? "online" : "idle"],
                      ["REST", API_BASE_URL],
                      ["WS", WS_EVENTS_URL],
                    ].map(([label, val]) => (
                      <div
                        key={String(label)}
                        className="flex flex-col gap-0.5 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                      >
                        <dt className="font-mono text-[10px] tracking-[0.06em] text-fg-muted">
                          {label}
                        </dt>
                        <dd className="font-mono text-fg tabular-nums break-all sm:text-right">
                          {val}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </CardContent>
              </Card>

              <Card>
                <CardHeader className="border-b border-border pb-3">
                  <CardTitle>Directories</CardTitle>
                </CardHeader>
                <CardContent className="pt-2">
                  <div className="divide-y divide-border-subtle">
                    <DirectoryCardRow label="Data" info={diag.directories.data_dir} />
                    <DirectoryCardRow label="Downloads" info={diag.directories.download_dir} />
                    <DirectoryCardRow label="Temp" info={diag.directories.temp_dir} />
                  </div>
                  {(diag.database.wal_mode || diag.database.shm_mode) && (
                    <div className="mt-3 rounded-[4px] border border-border bg-input px-3 py-2 font-mono text-[11px] text-fg-muted">
                      WAL {diag.database.wal_mode ?? "—"} · SHM {diag.database.shm_mode ?? "—"}
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>

            {Array.isArray(diag.native_manifests) && (
              <Card>
                <CardHeader className="border-b border-border pb-3">
                  <CardTitle>Native Hosts</CardTitle>
                </CardHeader>
                <CardContent className="pt-4">
                  {diag.native_manifests.length === 0 ? (
                    <p className="font-mono text-xs text-fg-muted">NONE</p>
                  ) : (
                    <div className="divide-y divide-border-subtle rounded-[4px] border border-border">
                      {diag.native_manifests.map((entry) => (
                        <div
                          key={entry.browser}
                          className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                        >
                          <div>
                            <div className="font-medium text-fg">{entry.browser}</div>
                            <div className="font-mono text-[10px] text-fg-muted tabular-nums">
                              origins: {entry.origin_count}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <CheckBadge ok={entry.exists} trueLabel="PRESENT" falseLabel="MISSING" />
                            <CheckBadge ok={entry.valid} trueLabel="VALID" falseLabel="INVALID" />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4 font-mono text-[10px] tracking-[0.06em] text-fg-muted">
              <span>LOCAL-FIRST · ZERO TELEMETRY</span>
              <span>APACHE-2.0</span>
            </div>
          </div>
        )}
      </AuthGate>
    </div>
  );
}
