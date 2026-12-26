"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  clearStoredToken,
  consumeHashToken,
  getStoredToken,
  setStoredToken,
  tryBootstrapToken,
  type BootstrapResult,
} from "@/lib/auth";
import { ApiError, yoinkApi } from "@/lib/api";
import { YoinkWsClient, type WsConnectionStatus } from "@/lib/ws";
import type {
  BrowserStatusDTO,
  DownloadDTO,
  HealthDTO,
  ProgressBatchItem,
  QueueDTO,
  ServerEventEnvelope,
} from "@/types/contracts";

interface YoinkContextValue {
  token: string | null;
  hasToken: boolean;
  authReady: boolean;
  authError: boolean;
  backendOnline: boolean;
  backendInfo: HealthDTO | null;
  wsStatus: WsConnectionStatus;
  liveAggregateSpeedBps: number | null;
  globalSearch: string;
  setGlobalSearch: (value: string) => void;
  addModalOpen: boolean;
  setAddModalOpen: (open: boolean) => void;
  pairModalOpen: boolean;
  setPairModalOpen: (open: boolean) => void;
  saveToken: (token: string) => void;
  disconnectToken: () => void;
  retryAutoPair: () => Promise<BootstrapResult>;
  reconnectWs: () => void;
  reportAuthError: () => void;
  refreshHealth: () => Promise<void>;
}

const YoinkContext = React.createContext<YoinkContextValue | null>(null);

function isDownloadDTO(value: unknown): value is DownloadDTO {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof (value as { id?: unknown }).id === "string" &&
    "state" in value &&
    typeof (value as { state?: unknown }).state === "string"
  );
}

function isBrowserStatusDTO(value: unknown): value is BrowserStatusDTO {
  return (
    typeof value === "object" &&
    value !== null &&
    "connected" in value &&
    typeof (value as { connected?: unknown }).connected === "boolean" &&
    "mode" in value &&
    typeof (value as { mode?: unknown }).mode === "string"
  );
}

export function YoinkProvider({ children }: { children: React.ReactNode }) {
  const queryClient = useQueryClient();
  const [token, setToken] = React.useState<string | null>(null);
  const [authReady, setAuthReady] = React.useState(false);
  const [authError, setAuthError] = React.useState(false);
  const [backendOnline, setBackendOnline] = React.useState(false);
  const [backendInfo, setBackendInfo] = React.useState<HealthDTO | null>(null);
  const [wsStatus, setWsStatus] = React.useState<WsConnectionStatus>("disconnected");
  const [liveAggregateSpeedBps, setLiveAggregateSpeedBps] = React.useState<number | null>(
    null
  );
  const [globalSearch, setGlobalSearch] = React.useState("");
  const [addModalOpen, setAddModalOpen] = React.useState(false);
  const [pairModalOpen, setPairModalOpen] = React.useState(false);

  const tokenRef = React.useRef<string | null>(null);
  tokenRef.current = token;
  const wsClientRef = React.useRef<YoinkWsClient | null>(null);
  const invalidateTimerRef = React.useRef<number | null>(null);
  const bootstrapAttemptedRef = React.useRef(false);

  // Initial auth discovery:
  // (a) strip #token=... (only persists if no existing token is stored),
  // (b) existing localStorage token,
  // (c) guarded POST /api/bootstrap-token once when auto-pair is enabled.
  React.useEffect(() => {
    let active = true;

    async function initAuth() {
      const existingBeforeHash = getStoredToken();
      const fromHash = consumeHashToken();
      if (existingBeforeHash) {
        if (!active) return;
        setToken(existingBeforeHash);
        setAuthReady(true);
        return;
      }

      if (fromHash) {
        if (!active) return;
        setToken(fromHash);
        setAuthError(false);
        setAuthReady(true);
        return;
      }

      if (!bootstrapAttemptedRef.current) {
        bootstrapAttemptedRef.current = true;
        const result = await tryBootstrapToken();
        if (!active) return;
        if (result.ok && result.token) {
          setToken(result.token);
          setAuthError(false);
        }
      }

      if (active) {
        setAuthReady(true);
      }
    }

    void initAuth();
    return () => {
      active = false;
    };
  }, []);

  const refreshHealth = React.useCallback(async () => {
    try {
      const info = await yoinkApi.health();
      setBackendOnline(true);
      setBackendInfo(info);
    } catch {
      setBackendOnline(false);
      setBackendInfo(null);
    }
  }, []);

  React.useEffect(() => {
    void refreshHealth();
    const interval = window.setInterval(
      () => {
        void refreshHealth();
      },
      backendOnline ? 30_000 : 8_000
    );
    return () => window.clearInterval(interval);
  }, [backendOnline, refreshHealth]);

  const scheduleStatsRefresh = React.useCallback(() => {
    if (invalidateTimerRef.current !== null) return;
    invalidateTimerRef.current = window.setTimeout(() => {
      invalidateTimerRef.current = null;
      void queryClient.invalidateQueries({ queryKey: ["queue"] });
      void queryClient.invalidateQueries({ queryKey: ["statistics"] });
      void queryClient.invalidateQueries({ queryKey: ["downloads"] });
    }, 500);
  }, [queryClient]);

  const handleWsEvent = React.useCallback(
    (event: ServerEventEnvelope) => {
      const data = event.data ?? {};

      switch (event.type) {
        case "auth_ok": {
          setAuthError(false);
          void queryClient.invalidateQueries({ queryKey: ["downloads"] });
          void queryClient.invalidateQueries({ queryKey: ["queue"] });
          void queryClient.invalidateQueries({ queryKey: ["statistics"] });
          void queryClient.invalidateQueries({ queryKey: ["browser-status"] });
          break;
        }

        case "snapshot": {
          const queueSnapshot = data.queue as Partial<QueueDTO> | undefined;
          if (typeof queueSnapshot?.aggregate_speed_bps === "number") {
            setLiveAggregateSpeedBps(queueSnapshot.aggregate_speed_bps);
          }
          if (isBrowserStatusDTO(data.browser_status)) {
            queryClient.setQueryData(["browser-status"], data.browser_status);
          }
          void queryClient.invalidateQueries({ queryKey: ["downloads"] });
          void queryClient.invalidateQueries({ queryKey: ["queue"] });
          void queryClient.invalidateQueries({ queryKey: ["statistics"] });
          break;
        }

        case "download.created":
        case "download.updated":
        case "download.completed":
        case "download.failed": {
          const dto = isDownloadDTO(data.download)
            ? data.download
            : isDownloadDTO(data)
              ? data
              : null;
          if (dto) {
            queryClient.setQueriesData<DownloadDTO>(
              { queryKey: ["download", dto.id] },
              (old) =>
                old
                  ? {
                      ...old,
                      ...dto,
                      segments: dto.segments ?? old.segments,
                      events: dto.events ?? old.events,
                    }
                  : dto
            );
            queryClient.setQueriesData<DownloadDTO[]>(
              { queryKey: ["downloads"] },
              (old) => {
                if (!Array.isArray(old)) return old;
                const idx = old.findIndex((item) => item.id === dto.id);
                if (idx === -1) return old;
                const next = [...old];
                next[idx] = { ...next[idx]!, ...dto };
                return next;
              }
            );
          }
          if (event.type === "download.completed" || event.type === "download.failed") {
            void queryClient.invalidateQueries({ queryKey: ["download"] });
          }
          scheduleStatsRefresh();
          break;
        }

        case "download.removed": {
          const removedId =
            typeof data.id === "string"
              ? data.id
              : typeof data.download_id === "string"
                ? data.download_id
                : null;
          if (removedId) {
            queryClient.removeQueries({ queryKey: ["download", removedId] });
            queryClient.setQueriesData<DownloadDTO[]>(
              { queryKey: ["downloads"] },
              (old) => {
                if (!Array.isArray(old)) return old;
                return old.filter((item) => item.id !== removedId);
              }
            );
          }
          scheduleStatsRefresh();
          break;
        }

        case "download.progress_batch": {
          const rawItems = Array.isArray(data.items) ? data.items : [];
          const items = rawItems.filter(
            (entry): entry is ProgressBatchItem =>
              typeof entry === "object" &&
              entry !== null &&
              typeof (entry as { id?: unknown }).id === "string"
          );

          if (typeof data.aggregate_speed_bps === "number") {
            setLiveAggregateSpeedBps(data.aggregate_speed_bps);
          } else if (items.length > 0) {
            let sum = 0;
            let hasSpeed = false;
            for (const entry of items) {
              if (typeof entry.current_speed_bps === "number") {
                sum += entry.current_speed_bps;
                hasSpeed = true;
              }
            }
            if (hasSpeed) {
              setLiveAggregateSpeedBps(sum);
            }
          }

          if (items.length > 0) {
            const byId = new Map(items.map((item) => [item.id, item]));
            queryClient.setQueriesData<DownloadDTO[]>(
              { queryKey: ["downloads"] },
              (old) => {
                if (!Array.isArray(old)) return old;
                let changed = false;
                const next = old.map((dl) => {
                  const patch = byId.get(dl.id);
                  if (!patch) return dl;
                  changed = true;
                  return {
                    ...dl,
                    ...(patch.state !== undefined ? { state: patch.state } : {}),
                    ...(patch.downloaded_bytes !== undefined
                      ? { downloaded_bytes: patch.downloaded_bytes }
                      : {}),
                    ...(patch.total_bytes !== undefined ? { total_bytes: patch.total_bytes } : {}),
                    ...(patch.progress_percent !== undefined
                      ? { progress_percent: patch.progress_percent }
                      : {}),
                    ...(patch.current_speed_bps !== undefined
                      ? { current_speed_bps: patch.current_speed_bps }
                      : {}),
                    ...(patch.avg_speed_bps !== undefined
                      ? { avg_speed_bps: patch.avg_speed_bps }
                      : {}),
                    ...(patch.eta_seconds !== undefined ? { eta_seconds: patch.eta_seconds } : {}),
                    ...(patch.active_connections !== undefined
                      ? { active_connections: patch.active_connections }
                      : {}),
                  };
                });
                return changed ? next : old;
              }
            );

            for (const patch of items) {
              queryClient.setQueryData<DownloadDTO>(["download", patch.id], (old) => {
                if (!old) return old;
                return {
                  ...old,
                  ...(patch.state !== undefined ? { state: patch.state } : {}),
                  ...(patch.downloaded_bytes !== undefined
                    ? { downloaded_bytes: patch.downloaded_bytes }
                    : {}),
                  ...(patch.total_bytes !== undefined ? { total_bytes: patch.total_bytes } : {}),
                  ...(patch.progress_percent !== undefined
                    ? { progress_percent: patch.progress_percent }
                    : {}),
                  ...(patch.current_speed_bps !== undefined
                    ? { current_speed_bps: patch.current_speed_bps }
                    : {}),
                  ...(patch.avg_speed_bps !== undefined
                    ? { avg_speed_bps: patch.avg_speed_bps }
                    : {}),
                  ...(patch.eta_seconds !== undefined ? { eta_seconds: patch.eta_seconds } : {}),
                  ...(patch.active_connections !== undefined
                    ? { active_connections: patch.active_connections }
                    : {}),
                  ...(patch.segments !== undefined ? { segments: patch.segments } : {}),
                };
              });
            }
          }
          break;
        }

        case "queue.updated": {
          void queryClient.invalidateQueries({ queryKey: ["queue"] });
          break;
        }

        case "settings.updated": {
          void queryClient.invalidateQueries({ queryKey: ["settings"] });
          void queryClient.invalidateQueries({ queryKey: ["browser-status"] });
          break;
        }

        case "browser.status": {
          if (isBrowserStatusDTO(data)) {
            queryClient.setQueryData(["browser-status"], data);
          } else {
            void queryClient.invalidateQueries({ queryKey: ["browser-status"] });
          }
          break;
        }

        case "pong":
          break;
      }
    },
    [queryClient, scheduleStatsRefresh]
  );

  React.useEffect(() => {
    if (!authReady) return;
    if (!token) {
      wsClientRef.current?.stop();
      wsClientRef.current = null;
      setWsStatus("disconnected");
      setLiveAggregateSpeedBps(null);
      return;
    }

    const client = new YoinkWsClient({
      getToken: () => tokenRef.current,
      onStatusChange: (status) => {
        setWsStatus(status);
        if (status === "auth_failed") {
          setAuthError(true);
        } else if (status === "connected") {
          setAuthError(false);
          setBackendOnline(true);
        }
      },
      onEvent: handleWsEvent,
    });

    wsClientRef.current = client;
    client.start();

    return () => {
      client.stop();
      if (wsClientRef.current === client) {
        wsClientRef.current = null;
      }
    };
  }, [authReady, token, handleWsEvent]);

  React.useEffect(() => {
    return () => {
      if (invalidateTimerRef.current !== null) {
        window.clearTimeout(invalidateTimerRef.current);
      }
    };
  }, []);

  React.useEffect(() => {
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.query.state.error instanceof ApiError) {
        if (event.query.state.error.status === 401 && tokenRef.current) {
          setAuthError(true);
        }
      }
    });
    return () => unsubscribe();
  }, [queryClient]);

  const saveToken = React.useCallback(
    (nextToken: string) => {
      const trimmed = nextToken.trim();
      if (!trimmed) return;
      setStoredToken(trimmed);
      setToken(trimmed);
      setAuthError(false);
      void queryClient.invalidateQueries();
      if (wsClientRef.current) {
        wsClientRef.current.reconnectNow();
      }
    },
    [queryClient]
  );

  const disconnectToken = React.useCallback(() => {
    clearStoredToken();
    setToken(null);
    setAuthError(false);
    setLiveAggregateSpeedBps(null);
    queryClient.clear();
  }, [queryClient]);

  const retryAutoPair = React.useCallback(async () => {
    const result = await tryBootstrapToken();
    if (result.ok && result.token) {
      setToken(result.token);
      setAuthError(false);
      void queryClient.invalidateQueries();
    }
    return result;
  }, [queryClient]);

  const reconnectWs = React.useCallback(() => {
    wsClientRef.current?.reconnectNow();
  }, []);

  const reportAuthError = React.useCallback(() => {
    setAuthError(true);
  }, []);

  const value = React.useMemo<YoinkContextValue>(
    () => ({
      token,
      hasToken: Boolean(token),
      authReady,
      authError,
      backendOnline,
      backendInfo,
      wsStatus,
      liveAggregateSpeedBps,
      globalSearch,
      setGlobalSearch,
      addModalOpen,
      setAddModalOpen,
      pairModalOpen,
      setPairModalOpen,
      saveToken,
      disconnectToken,
      retryAutoPair,
      reconnectWs,
      reportAuthError,
      refreshHealth,
    }),
    [
      token,
      authReady,
      authError,
      backendOnline,
      backendInfo,
      wsStatus,
      liveAggregateSpeedBps,
      globalSearch,
      addModalOpen,
      pairModalOpen,
      saveToken,
      disconnectToken,
      retryAutoPair,
      reconnectWs,
      reportAuthError,
      refreshHealth,
    ]
  );

  return (
    <YoinkContext.Provider value={value}>{children}</YoinkContext.Provider>
  );
}

export function useYoink(): YoinkContextValue {
  const ctx = React.useContext(YoinkContext);
  if (!ctx) {
    throw new Error("useYoink must be used inside YoinkProvider");
  }
  return ctx;
}
