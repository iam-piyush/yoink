"use client";

import * as React from "react";
import { KeyRound, Loader2, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { useYoink } from "@/components/providers/yoink-provider";
import { API_BASE_URL } from "@/lib/api";

export function AuthGate({ children }: { children: React.ReactNode }) {
  const { authReady, backendOnline, hasToken, authError, setPairModalOpen, refreshHealth } =
    useYoink();

  if (!authReady) {
    return (
      <div className="flex items-center justify-center py-20 font-mono text-xs text-fg-muted">
        <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        <span>CONNECTING</span>
      </div>
    );
  }

  if (!backendOnline && !hasToken) {
    return (
      <EmptyState
        icon={WifiOff}
        title="Agent Offline"
        description={API_BASE_URL}
        action={
          <Button variant="primary" size="sm" onClick={() => void refreshHealth()}>
            Retry
          </Button>
        }
      />
    );
  }

  if (!hasToken || authError) {
    return (
      <EmptyState
        icon={KeyRound}
        title={authError ? "Token Rejected" : "Unpaired"}
        action={
          <Button variant="primary" size="sm" onClick={() => setPairModalOpen(true)}>
            Pair Token
          </Button>
        }
      />
    );
  }

  return <>{children}</>;
}
