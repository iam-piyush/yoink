"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { yoinkApi, type ListDownloadsParams, ApiError } from "@/lib/api";
import { useYoink } from "@/components/providers/yoink-provider";
import { useToast } from "@/components/providers/toast-provider";
import type { CreateDownloadRequest, SettingsUpdateRequest } from "@/types/contracts";

function extractErrorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "An unexpected error occurred.";
}

export function useDownloads(params: ListDownloadsParams = {}) {
  const { hasToken, authError, wsStatus } = useYoink();
  return useQuery({
    queryKey: ["downloads", params],
    queryFn: () => yoinkApi.listDownloads(params),
    enabled: hasToken && !authError,
    refetchInterval: wsStatus === "connected" ? 15_000 : 5_000,
  });
}

export function useDownloadDetail(id: string) {
  const { hasToken, authError, wsStatus } = useYoink();
  return useQuery({
    queryKey: ["download", id],
    queryFn: () => yoinkApi.getDownload(id),
    enabled: hasToken && !authError && Boolean(id),
    refetchInterval: wsStatus === "connected" ? 10_000 : 3_000,
  });
}

export function useQueue() {
  const { hasToken, authError, wsStatus } = useYoink();
  return useQuery({
    queryKey: ["queue"],
    queryFn: () => yoinkApi.getQueue(),
    enabled: hasToken && !authError,
    refetchInterval: wsStatus === "connected" ? 10_000 : 4_000,
  });
}

export function useStatistics() {
  const { hasToken, authError, wsStatus } = useYoink();
  return useQuery({
    queryKey: ["statistics"],
    queryFn: () => yoinkApi.getStatistics(),
    enabled: hasToken && !authError,
    refetchInterval: wsStatus === "connected" ? 4_000 : 5_000,
  });
}

export function useBrowserStatus() {
  const { hasToken, authError, wsStatus } = useYoink();
  return useQuery({
    queryKey: ["browser-status"],
    queryFn: () => yoinkApi.getBrowserStatus(),
    enabled: hasToken && !authError,
    refetchInterval: wsStatus === "connected" ? 15_000 : 8_000,
  });
}

export function useSettings() {
  const { hasToken, authError } = useYoink();
  return useQuery({
    queryKey: ["settings"],
    queryFn: () => yoinkApi.getSettings(),
    enabled: hasToken && !authError,
  });
}

export function useDiagnostics() {
  const { hasToken, authError } = useYoink();
  return useQuery({
    queryKey: ["diagnostics"],
    queryFn: () => yoinkApi.getDiagnostics(),
    enabled: hasToken && !authError,
  });
}

export function useDownloadActions() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["downloads"] });
    void queryClient.invalidateQueries({ queryKey: ["queue"] });
    void queryClient.invalidateQueries({ queryKey: ["statistics"] });
  };

  const pause = useMutation({
    mutationFn: (id: string) => yoinkApi.pauseDownload(id),
    onSuccess: (_data, id) => {
      void queryClient.invalidateQueries({ queryKey: ["download", id] });
      invalidateAll();
      toast({ title: "Pause requested", tone: "info" });
    },
    onError: (err) => {
      toast({ title: "Failed to pause download", description: extractErrorMessage(err), tone: "error" });
    },
  });

  const resume = useMutation({
    mutationFn: (id: string) => yoinkApi.resumeDownload(id),
    onSuccess: (_data, id) => {
      void queryClient.invalidateQueries({ queryKey: ["download", id] });
      invalidateAll();
      toast({ title: "Download resumed", tone: "success" });
    },
    onError: (err) => {
      toast({ title: "Failed to resume download", description: extractErrorMessage(err), tone: "error" });
    },
  });

  const cancel = useMutation({
    mutationFn: (id: string) => yoinkApi.cancelDownload(id),
    onSuccess: (_data, id) => {
      void queryClient.invalidateQueries({ queryKey: ["download", id] });
      invalidateAll();
      toast({ title: "Download cancelled", tone: "warning" });
    },
    onError: (err) => {
      toast({ title: "Failed to cancel download", description: extractErrorMessage(err), tone: "error" });
    },
  });

  const retry = useMutation({
    mutationFn: (id: string) => yoinkApi.retryDownload(id),
    onSuccess: (_data, id) => {
      void queryClient.invalidateQueries({ queryKey: ["download", id] });
      invalidateAll();
      toast({ title: "Retry queued", tone: "success" });
    },
    onError: (err) => {
      toast({ title: "Failed to retry download", description: extractErrorMessage(err), tone: "error" });
    },
  });

  const restart = useMutation({
    mutationFn: (id: string) => yoinkApi.restartDownload(id),
    onSuccess: (_data, id) => {
      void queryClient.invalidateQueries({ queryKey: ["download", id] });
      invalidateAll();
      toast({ title: "Restart queued", tone: "info" });
    },
    onError: (err) => {
      toast({ title: "Failed to restart download", description: extractErrorMessage(err), tone: "error" });
    },
  });

  const remove = useMutation({
    mutationFn: ({ id, deleteFile = false }: { id: string; deleteFile?: boolean }) =>
      yoinkApi.deleteDownload(id, deleteFile),
    onSuccess: (_data, vars) => {
      queryClient.removeQueries({ queryKey: ["download", vars.id] });
      invalidateAll();
      toast({
        title: vars.deleteFile ? "Download and file removed" : "History entry removed",
        tone: "info",
      });
    },
    onError: (err) => {
      toast({ title: "Failed to remove download", description: extractErrorMessage(err), tone: "error" });
    },
  });

  const openFile = useMutation({
    mutationFn: (id: string) => yoinkApi.openFile(id),
    onError: (err) => {
      toast({ title: "Could not open file", description: extractErrorMessage(err), tone: "error" });
    },
  });

  const openFolder = useMutation({
    mutationFn: (id: string) => yoinkApi.openFolder(id),
    onError: (err) => {
      toast({ title: "Could not open folder", description: extractErrorMessage(err), tone: "error" });
    },
  });

  const setPriority = useMutation({
    mutationFn: ({ id, priority }: { id: string; priority: number }) =>
      yoinkApi.setPriority(id, priority),
    onSuccess: (_data, vars) => {
      void queryClient.invalidateQueries({ queryKey: ["download", vars.id] });
      invalidateAll();
      toast({ title: `Priority updated to ${vars.priority}`, tone: "success" });
    },
    onError: (err) => {
      toast({ title: "Failed to update priority", description: extractErrorMessage(err), tone: "error" });
    },
  });

  const setConnections = useMutation({
    mutationFn: ({
      id,
      maxConnections,
      autoTune = false,
    }: {
      id: string;
      maxConnections: number;
      autoTune?: boolean;
    }) => yoinkApi.setConnections(id, maxConnections, autoTune),
    onSuccess: (_data, vars) => {
      void queryClient.invalidateQueries({ queryKey: ["download", vars.id] });
      invalidateAll();
      toast({
        title: vars.autoTune
          ? "Auto-Tune enabled"
          : `Connections set to ${vars.maxConnections}`,
        description: vars.autoTune
          ? "Stepping 4 -> 8 -> 16 -> 24 -> 32 -> 48 -> 64 until speed plateaus or server throttles."
          : "Work-stealing will split remaining chunks automatically.",
        tone: "success",
      });
    },
    onError: (err) => {
      toast({ title: "Failed to update connections", description: extractErrorMessage(err), tone: "error" });
    },
  });

  const pauseAll = useMutation({
    mutationFn: () => yoinkApi.pauseAll(),
    onSuccess: (res) => {
      invalidateAll();
      toast({
        title: `Paused ${res.count} download${res.count === 1 ? "" : "s"}`,
        tone: "info",
      });
    },
    onError: (err) => {
      toast({ title: "Failed to pause all", description: extractErrorMessage(err), tone: "error" });
    },
  });

  const resumeAll = useMutation({
    mutationFn: () => yoinkApi.resumeAll(),
    onSuccess: (res) => {
      invalidateAll();
      toast({
        title: `Resumed ${res.count} download${res.count === 1 ? "" : "s"}`,
        tone: "success",
      });
    },
    onError: (err) => {
      toast({ title: "Failed to resume all", description: extractErrorMessage(err), tone: "error" });
    },
  });

  const create = useMutation({
    mutationFn: (payload: CreateDownloadRequest) => yoinkApi.createDownload(payload),
    onSuccess: (dl) => {
      invalidateAll();
      toast({ title: "Download queued", description: dl.filename, tone: "success" });
    },
    onError: (err) => {
      toast({ title: "Failed to add download", description: extractErrorMessage(err), tone: "error" });
    },
  });

  return {
    pause,
    resume,
    cancel,
    retry,
    restart,
    remove,
    openFile,
    openFolder,
    setPriority,
    setConnections,
    pauseAll,
    resumeAll,
    create,
  };
}

export function useUpdateSettings() {
  const queryClient = useQueryClient();
  const { toast } = useToast();

  return useMutation({
    mutationFn: (payload: SettingsUpdateRequest) => yoinkApi.updateSettings(payload),
    onSuccess: (data) => {
      queryClient.setQueryData(["settings"], data);
      void queryClient.invalidateQueries({ queryKey: ["queue"] });
      void queryClient.invalidateQueries({ queryKey: ["browser-status"] });
      toast({ title: "Settings saved", tone: "success" });
    },
    onError: (err) => {
      toast({
        title: "Failed to save settings",
        description: extractErrorMessage(err),
        tone: "error",
      });
    },
  });
}
