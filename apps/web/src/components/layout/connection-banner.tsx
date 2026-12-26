"use client";

import { KeyRound, RefreshCw, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useYoink } from "@/components/providers/yoink-provider";
import { API_BASE_URL } from "@/lib/api";

export function ConnectionBanner() {
  const {
    authReady,
    backendOnline,
    hasToken,
    authError,
    setPairModalOpen,
    refreshHealth,
  } = useYoink();

  if (!authReady) return null;

  if (!backendOnline) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 border-b border-rose-500/25 bg-rose-500/10 px-4 py-2 font-mono text-[11px] text-rose-600 dark:text-rose-400 lg:px-8"
      >
        <div className="flex items-center gap-2">
          <WifiOff className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>AGENT OFFLINE · {API_BASE_URL}</span>
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => void refreshHealth()}
          className="h-7 border-rose-500/30 text-rose-600 hover:bg-rose-500/15 dark:text-rose-300"
        >
          <RefreshCw className="h-3 w-3" aria-hidden="true" />
          <span>Retry</span>
        </Button>
      </div>
    );
  }

  if (!hasToken || authError) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 border-b border-border bg-elevated px-4 py-2 font-mono text-[11px] text-fg-secondary lg:px-8"
      >
        <div className="flex items-center gap-2">
          <KeyRound className="h-3.5 w-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
          <span>{authError ? "TOKEN REJECTED" : "UNPAIRED"}</span>
        </div>
        <Button
          variant="primary"
          size="sm"
          onClick={() => setPairModalOpen(true)}
          className="h-7"
        >
          Pair Token
        </Button>
      </div>
    );
  }

  return null;
}
