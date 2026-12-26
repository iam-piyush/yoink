"use client";

import * as React from "react";
import { Chrome, Save } from "lucide-react";
import { PageHeader } from "@/components/layout/page-header";
import { AuthGate } from "@/components/layout/auth-gate";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  useBrowserStatus,
  useSettings,
  useUpdateSettings,
} from "@/hooks/use-downloads";
import { formatRelativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { InterceptionMode } from "@/types/contracts";

const MODES: Array<{
  value: InterceptionMode;
  title: string;
}> = [
  { value: "always", title: "Always Intercept" },
  { value: "ask", title: "Ask Each Time" },
  { value: "browser", title: "Browser Default" },
  { value: "paused", title: "Paused" },
];

export default function BrowserIntegrationPage() {
  const { data: status } = useBrowserStatus();
  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();

  const [mode, setMode] = React.useState<InterceptionMode>("always");

  React.useEffect(() => {
    setMode(settings?.interception_mode ?? status?.mode ?? "always");
  }, [settings?.interception_mode, status?.mode]);

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    updateSettings.mutate({ interception_mode: mode });
  };

  return (
    <div>
      <PageHeader title="Browser" />

      <AuthGate>
        <div className="space-y-4">
          <Card className="panel-frame">
            <CardContent className="p-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                  <div className="flex h-9 w-9 items-center justify-center rounded-[4px] border border-border bg-elevated">
                    <Chrome className="h-4 w-4 text-fg" aria-hidden="true" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <h2 className="text-[13px] font-medium text-fg">
                        {status?.browser_name ?? "Chromium Extension"}
                      </h2>
                      <Badge variant={status?.connected ? "emerald" : "outline"}>
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            status?.connected ? "bg-emerald-500" : "bg-fg-muted"
                          }`}
                          aria-hidden="true"
                        />
                        <span>{status?.connected ? "ONLINE" : "OFFLINE"}</span>
                      </Badge>
                    </div>
                    <p className="mt-0.5 font-mono text-[11px] text-fg-muted tabular-nums">
                      v{status?.extension_version ?? "—"} · ping {formatRelativeTime(status?.last_heartbeat_at)}
                    </p>
                  </div>
                </div>
                <Badge variant={status?.native_host_connected ? "emerald" : "outline"}>
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      status?.native_host_connected ? "bg-emerald-500" : "bg-fg-muted"
                    }`}
                    aria-hidden="true"
                  />
                  <span>
                    HOST {status?.native_host_connected ? "CONNECTED" : "OFFLINE"}
                  </span>
                </Badge>
              </div>
            </CardContent>
          </Card>

          <form onSubmit={handleSave}>
            <Card>
              <CardHeader className="border-b border-border pb-3">
                <CardTitle>Interception Mode</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4 pt-4">
                <div
                  role="radiogroup"
                  aria-label="Interception mode"
                  className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4"
                >
                  {MODES.map((item) => {
                    const selected = mode === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setMode(item.value)}
                        className={cn(
                          "flex flex-col items-start gap-2 rounded-[4px] border p-3.5 text-left transition-colors duration-150",
                          selected
                            ? "border-accent bg-accent text-accent-fg"
                            : "border-border bg-input text-fg hover:border-border-strong"
                        )}
                      >
                        <span className="text-xs font-medium">{item.title}</span>
                        <code
                          className={cn(
                            "font-mono text-[10px] uppercase tracking-[0.06em]",
                            selected ? "text-accent-fg/75" : "text-fg-muted"
                          )}
                        >
                          {item.value}
                        </code>
                      </button>
                    );
                  })}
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

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader className="border-b border-border pb-3">
                <CardTitle>Native Host Setup</CardTitle>
              </CardHeader>
              <CardContent className="pt-4">
                <ol className="list-decimal space-y-1.5 pl-4 font-mono text-[11px] text-fg-secondary">
                  <li>
                    Load unpacked <code className="text-fg">apps/extension/dist</code>
                  </li>
                  <li>
                    Run <code className="text-fg">scripts/&lt;os&gt;/install-native-host &lt;EXT_ID&gt;</code>
                  </li>
                  <li>
                    Confirm <code className="text-fg">HOST CONNECTED</code> above
                  </li>
                </ol>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="border-b border-border pb-3">
                <CardTitle>MV3 Constraints</CardTitle>
              </CardHeader>
              <CardContent className="pt-4">
                <ul className="list-disc space-y-1.5 pl-4 font-mono text-[11px] text-fg-secondary">
                  <li>No <code className="text-fg">blob:</code> / <code className="text-fg">data:</code> interception</li>
                  <li>No HttpOnly cookie extraction</li>
                  <li>No DRM / encrypted MSE streams</li>
                </ul>
              </CardContent>
            </Card>
          </div>
        </div>
      </AuthGate>
    </div>
  );
}
