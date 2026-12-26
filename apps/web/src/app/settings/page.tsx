"use client";

import * as React from "react";
import { AlertTriangle, Lock, LogOut, RefreshCw, Save } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { useYoink } from "@/components/providers/yoink-provider";
import { useToast } from "@/components/providers/toast-provider";
import { useSettings, useUpdateSettings } from "@/hooks/use-downloads";
import { yoinkApi } from "@/lib/api";
import type { ConflictPolicy } from "@/types/contracts";

function ReadOnlyEnvRow({
  label,
  value,
  envVar,
  warning = false,
}: {
  label: string;
  value: string;
  envVar: string;
  warning?: boolean;
}) {
  return (
    <div
      className={`flex flex-col gap-1.5 rounded-[4px] border px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4 ${
        warning
          ? "border-rose-500/30 bg-rose-500/10"
          : "border-border bg-input"
      }`}
    >
      <div className="flex items-center gap-2 text-xs">
        {warning ? (
          <AlertTriangle className="h-3.5 w-3.5 text-rose-500" aria-hidden="true" />
        ) : (
          <Lock className="h-3 w-3 text-fg-muted" aria-hidden="true" />
        )}
        <span className="font-medium text-fg">{label}</span>
        <code className="hidden font-mono text-[10px] text-fg-muted md:inline">
          {envVar}
        </code>
      </div>
      <code className="shrink-0 font-mono text-[11px] text-fg-secondary break-all">
        {value}
      </code>
    </div>
  );
}

export default function SettingsPage() {
  const {
    hasToken,
    authError,
    saveToken,
    disconnectToken,
    retryAutoPair,
    setPairModalOpen,
  } = useYoink();
  const { toast } = useToast();
  const { data: settings, isLoading } = useSettings();
  const updateSettings = useUpdateSettings();

  const [maxConcurrent, setMaxConcurrent] = React.useState("3");
  const [maxConnections, setMaxConnections] = React.useState("8");
  const [globalSpeedKbps, setGlobalSpeedKbps] = React.useState("0");
  const [minSegmentMb, setMinSegmentMb] = React.useState("2");
  const [maxFileSizeGb, setMaxFileSizeGb] = React.useState("100");
  const [minFreeDiskMb, setMinFreeDiskMb] = React.useState("100");
  const [maxRetries, setMaxRetries] = React.useState("3");
  const [conflictPolicy, setConflictPolicy] = React.useState<ConflictPolicy>("rename");
  const [autoCategorize, setAutoCategorize] = React.useState(true);

  const [tokenInput, setTokenInput] = React.useState("");
  const [pairing, setPairing] = React.useState(false);

  React.useEffect(() => {
    if (!settings) return;
    setMaxConcurrent(String(settings.max_concurrent_downloads));
    setMaxConnections(String(settings.max_connections_per_download));
    setGlobalSpeedKbps(String(Math.round(settings.global_speed_limit_bps / 1024)));
    setMinSegmentMb((settings.min_segment_size_bytes / (1024 * 1024)).toFixed(1));
    setMaxFileSizeGb((settings.max_file_size_bytes / (1024 * 1024 * 1024)).toFixed(1));
    setMinFreeDiskMb(String(Math.round(settings.min_free_disk_bytes / (1024 * 1024))));
    setMaxRetries(String(settings.max_retries));
    setConflictPolicy(settings.default_conflict_policy);
    setAutoCategorize(Boolean(settings.auto_categorize));
  }, [settings]);

  const handleSaveSettings = (e: React.FormEvent) => {
    e.preventDefault();
    const minSegBytes = Math.max(
      1024,
      Math.round((Number(minSegmentMb) || 2) * 1024 * 1024)
    );
    const maxFileBytes = Math.max(
      1,
      Math.round((Number(maxFileSizeGb) || 100) * 1024 * 1024 * 1024)
    );
    const minFreeBytes = Math.max(
      0,
      Math.round((Number(minFreeDiskMb) || 0) * 1024 * 1024)
    );
    const speedBps = Math.max(0, Math.round((Number(globalSpeedKbps) || 0) * 1024));

    updateSettings.mutate({
      max_concurrent_downloads: Math.max(1, Math.min(32, Number(maxConcurrent) || 3)),
      max_connections_per_download: Math.max(1, Math.min(64, Number(maxConnections) || 8)),
      global_speed_limit_bps: speedBps,
      min_segment_size_bytes: minSegBytes,
      max_file_size_bytes: maxFileBytes,
      min_free_disk_bytes: minFreeBytes,
      max_retries: Math.max(0, Math.min(20, Number(maxRetries) || 0)),
      default_conflict_policy: conflictPolicy,
      auto_categorize: autoCategorize,
    });
  };

  const handleManualPair = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = tokenInput.trim();
    if (!trimmed) return;
    setPairing(true);
    try {
      await yoinkApi.getDiagnostics(trimmed);
      saveToken(trimmed);
      setTokenInput("");
      toast({ title: "Paired", tone: "success" });
    } catch (err) {
      toast({
        title: "Invalid token",
        description: err instanceof Error ? err.message : undefined,
        tone: "error",
      });
    } finally {
      setPairing(false);
    }
  };

  const handleAutoPair = async () => {
    setPairing(true);
    const res = await retryAutoPair();
    setPairing(false);
    if (res.ok) {
      toast({ title: "Paired", tone: "success" });
    } else {
      toast({ title: "Auto-pair failed", description: res.message, tone: "warning" });
    }
  };

  return (
    <div>
      <PageHeader title="Settings" />

      <div className="space-y-4">
        <Card>
          <CardHeader className="border-b border-border pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle>Agent Token</CardTitle>
              <Badge
                variant={
                  hasToken && !authError
                    ? "emerald"
                    : authError
                      ? "rose"
                      : "outline"
                }
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    hasToken && !authError
                      ? "bg-emerald-500"
                      : authError
                        ? "bg-rose-500"
                        : "bg-fg-muted"
                  }`}
                  aria-hidden="true"
                />
                <span>
                  {hasToken && !authError
                    ? "PAIRED"
                    : authError
                      ? "INVALID"
                      : "UNPAIRED"}
                </span>
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="pt-4">
            <form onSubmit={(e) => void handleManualPair(e)} className="flex flex-wrap items-end gap-2">
              <div className="min-w-[240px] flex-1 space-y-1.5">
                <Label htmlFor="ff-settings-token">Bearer Token</Label>
                <Input
                  id="ff-settings-token"
                  type="password"
                  placeholder="~/.yoink/auth.token"
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  autoComplete="off"
                  className="font-mono text-xs"
                />
              </div>
              <Button type="submit" variant="primary" size="md" disabled={pairing || !tokenInput.trim()}>
                Save
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="md"
                onClick={() => void handleAutoPair()}
                disabled={pairing}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${pairing ? "animate-spin" : ""}`} aria-hidden="true" />
                <span>Auto-Pair</span>
              </Button>
              {hasToken && (
                <Button
                  type="button"
                  variant="ghost"
                  size="md"
                  onClick={() => {
                    disconnectToken();
                    toast({ title: "Unpaired", tone: "info" });
                  }}
                >
                  <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Unpair</span>
                </Button>
              )}
            </form>
          </CardContent>
        </Card>

        {!hasToken || authError ? (
          <Card className="p-8 text-center">
            <Button
              variant="primary"
              size="sm"
              onClick={() => setPairModalOpen(true)}
            >
              Pair Token
            </Button>
          </Card>
        ) : isLoading ? (
          <Card className="p-8 text-center font-mono text-xs text-fg-muted">
            LOADING
          </Card>
        ) : (
          <>
            <form onSubmit={handleSaveSettings}>
              <Card>
                <CardHeader className="border-b border-border pb-3">
                  <CardTitle>Engine</CardTitle>
                </CardHeader>
                <CardContent className="space-y-4 pt-4">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="ff-max-conc">Concurrency (1–32)</Label>
                      <Input
                        id="ff-max-conc"
                        type="number"
                        min={1}
                        max={32}
                        value={maxConcurrent}
                        onChange={(e) => setMaxConcurrent(e.target.value)}
                        className="font-mono tabular-nums"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ff-max-conn">Connections (1–64)</Label>
                      <Input
                        id="ff-max-conn"
                        type="number"
                        min={1}
                        max={64}
                        value={maxConnections}
                        onChange={(e) => setMaxConnections(e.target.value)}
                        className="font-mono tabular-nums"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ff-global-limit">Speed Limit (KB/s)</Label>
                      <Input
                        id="ff-global-limit"
                        type="number"
                        min={0}
                        placeholder="0"
                        value={globalSpeedKbps}
                        onChange={(e) => setGlobalSpeedKbps(e.target.value)}
                        className="font-mono tabular-nums"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ff-min-seg">Min Segment (MB)</Label>
                      <Input
                        id="ff-min-seg"
                        type="number"
                        step="0.1"
                        min={0.1}
                        value={minSegmentMb}
                        onChange={(e) => setMinSegmentMb(e.target.value)}
                        className="font-mono tabular-nums"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ff-max-size">Max File Size (GB)</Label>
                      <Input
                        id="ff-max-size"
                        type="number"
                        step="0.5"
                        min={0.1}
                        value={maxFileSizeGb}
                        onChange={(e) => setMaxFileSizeGb(e.target.value)}
                        className="font-mono tabular-nums"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ff-min-disk">Min Free Disk (MB)</Label>
                      <Input
                        id="ff-min-disk"
                        type="number"
                        min={0}
                        value={minFreeDiskMb}
                        onChange={(e) => setMinFreeDiskMb(e.target.value)}
                        className="font-mono tabular-nums"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ff-max-retries">Max Retries (0–20)</Label>
                      <Input
                        id="ff-max-retries"
                        type="number"
                        min={0}
                        max={20}
                        value={maxRetries}
                        onChange={(e) => setMaxRetries(e.target.value)}
                        className="font-mono tabular-nums"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="ff-conflict-default">Conflict Policy</Label>
                      <Select
                        id="ff-conflict-default"
                        value={conflictPolicy}
                        onChange={(e) => setConflictPolicy(e.target.value as ConflictPolicy)}
                      >
                        <option value="rename">Rename</option>
                        <option value="skip">Skip</option>
                        <option value="overwrite">Overwrite</option>
                      </Select>
                    </div>
                    <div className="flex items-end">
                      <div className="flex h-9 w-full items-center justify-between rounded-[4px] border border-border bg-input px-3">
                        <span className="font-mono text-[10px] uppercase tracking-[0.08em] text-fg-secondary">
                          Auto-Categorize
                        </span>
                        <Switch
                          checked={autoCategorize}
                          onCheckedChange={setAutoCategorize}
                          aria-label="Toggle auto-categorize"
                        />
                      </div>
                    </div>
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
                </CardContent>
              </Card>
            </form>

            <Card>
              <CardHeader className="border-b border-border pb-3">
                <CardTitle>Startup Env</CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 pt-4">
                <ReadOnlyEnvRow
                  label="Download Root"
                  value={settings?.download_dir ?? "—"}
                  envVar="YOINK_DOWNLOAD_DIR"
                />
                <ReadOnlyEnvRow
                  label="Private Network"
                  value={settings?.allow_private_network ? "true" : "false"}
                  envVar="YOINK_ALLOW_PRIVATE_NETWORK"
                  warning={Boolean(settings?.allow_private_network)}
                />
                <ReadOnlyEnvRow
                  label="Extension ID"
                  value={settings?.extension_id || "—"}
                  envVar="YOINK_EXTENSION_ID"
                />
                <ReadOnlyEnvRow
                  label="Bind Host"
                  value={settings?.bind_host ?? "—"}
                  envVar="YOINK_HOST"
                />
                <ReadOnlyEnvRow
                  label="Bind Port"
                  value={settings ? String(settings.bind_port) : "—"}
                  envVar="YOINK_PORT"
                />
              </CardContent>
            </Card>
          </>
        )}
      </div>
    </div>
  );
}
