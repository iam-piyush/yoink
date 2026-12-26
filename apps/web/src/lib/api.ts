import { getStoredToken } from "@/lib/auth";
import type {
  BrowserStatusDTO,
  BulkActionResponse,
  CreateDownloadRequest,
  DiagnosticsDTO,
  DownloadDTO,
  HealthDTO,
  OpenFileResponse,
  QueueDTO,
  SettingsDTO,
  SettingsUpdateRequest,
  StatisticsDTO,
} from "@/types/contracts";

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_YOINK_API_URL || "http://127.0.0.1:47620"
).replace(/\/+$/, "");

export const WS_EVENTS_URL =
  process.env.NEXT_PUBLIC_YOINK_WS_URL ||
  `${API_BASE_URL.replace(/^http/, "ws")}/api/v1/events`;

export class ApiError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface RequestOptions extends Omit<RequestInit, "body"> {
  body?: unknown;
  auth?: boolean;
  tokenOverride?: string | null;
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { body, auth = true, tokenOverride, headers: customHeaders, ...rest } = options;

  const headers = new Headers(customHeaders);
  headers.set("Accept", "application/json");
  if (body !== undefined) {
    headers.set("Content-Type", "application/json");
  }

  if (auth) {
    const token = tokenOverride ?? getStoredToken();
    if (!token) {
      throw new ApiError(
        401,
        "AUTH_REQUIRED",
        "Local agent token is required. Pair this dashboard with your Yoink agent."
      );
    }
    headers.set("Authorization", `Bearer ${token}`);
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...rest,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
  } catch {
    throw new ApiError(
      0,
      "NETWORK_ERROR",
      `Cannot reach Yoink agent at ${API_BASE_URL}. Ensure the backend is running.`
    );
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const contentType = response.headers.get("content-type") ?? "";
  const isJson = contentType.includes("application/json");
  const payload = isJson ? await response.json().catch(() => null) : null;

  if (!response.ok) {
    const errObj = payload as
      | {
          code?: string;
          message?: string;
          detail?: unknown;
          error?: { code?: string; message?: string; details?: Record<string, unknown> };
          details?: Record<string, unknown>;
        }
      | null;

    let code = errObj?.error?.code ?? errObj?.code ?? `HTTP_${response.status}`;
    let message =
      errObj?.error?.message ?? errObj?.message ?? `Request failed (${response.status})`;
    let details = errObj?.error?.details ?? errObj?.details;

    if (typeof errObj?.detail === "string") {
      message = errObj.detail;
    } else if (errObj?.detail && typeof errObj.detail === "object") {
      const d = errObj.detail as {
        code?: string;
        message?: string;
        details?: Record<string, unknown>;
      };
      if (d.code) code = d.code;
      if (d.message) message = d.message;
      if (d.details) details = d.details;
    }

    throw new ApiError(response.status, code, message, details);
  }

  return payload as T;
}

export interface ListDownloadsParams {
  state?: string;
  category?: string;
  search?: string;
  limit?: number;
  offset?: number;
  sort?: string;
}

export const yoinkApi = {
  health: () => request<HealthDTO>("/api/v1/health", { auth: false }),

  listDownloads: (params: ListDownloadsParams = {}) => {
    const searchParams = new URLSearchParams();
    if (params.state) searchParams.set("state", params.state);
    if (params.category) searchParams.set("category", params.category);
    if (params.search) searchParams.set("search", params.search);
    if (params.limit !== undefined) searchParams.set("limit", String(params.limit));
    if (params.offset !== undefined) searchParams.set("offset", String(params.offset));
    if (params.sort) searchParams.set("sort", params.sort);
    const qs = searchParams.toString();
    return request<DownloadDTO[]>(`/api/v1/downloads${qs ? `?${qs}` : ""}`);
  },

  createDownload: (payload: CreateDownloadRequest) =>
    request<DownloadDTO>("/api/v1/downloads", { method: "POST", body: payload }),

  getDownload: (id: string) =>
    request<DownloadDTO>(`/api/v1/downloads/${encodeURIComponent(id)}`),

  deleteDownload: (id: string, deleteFile = false) =>
    request<void>(
      `/api/v1/downloads/${encodeURIComponent(id)}?delete_file=${deleteFile ? "true" : "false"}`,
      { method: "DELETE" }
    ),

  pauseDownload: (id: string) =>
    request<DownloadDTO>(`/api/v1/downloads/${encodeURIComponent(id)}/pause`, { method: "POST" }),

  resumeDownload: (id: string) =>
    request<DownloadDTO>(`/api/v1/downloads/${encodeURIComponent(id)}/resume`, { method: "POST" }),

  cancelDownload: (id: string) =>
    request<DownloadDTO>(`/api/v1/downloads/${encodeURIComponent(id)}/cancel`, { method: "POST" }),

  retryDownload: (id: string) =>
    request<DownloadDTO>(`/api/v1/downloads/${encodeURIComponent(id)}/retry`, { method: "POST" }),

  restartDownload: (id: string) =>
    request<DownloadDTO>(`/api/v1/downloads/${encodeURIComponent(id)}/restart`, { method: "POST" }),

  openFile: (id: string) =>
    request<OpenFileResponse>(`/api/v1/downloads/${encodeURIComponent(id)}/open-file`, {
      method: "POST",
    }),

  openFolder: (id: string) =>
    request<OpenFileResponse>(`/api/v1/downloads/${encodeURIComponent(id)}/open-folder`, {
      method: "POST",
    }),

  setPriority: (id: string, priority: number) =>
    request<DownloadDTO>(`/api/v1/downloads/${encodeURIComponent(id)}/priority`, {
      method: "POST",
      body: { priority },
    }),

  setConnections: (id: string, maxConnections: number, autoTune = false) =>
    request<DownloadDTO>(`/api/v1/downloads/${encodeURIComponent(id)}/connections`, {
      method: "POST",
      body: { max_connections: maxConnections, auto_tune: autoTune },
    }),

  pauseAll: () =>
    request<BulkActionResponse>("/api/v1/downloads/pause-all", { method: "POST" }),

  resumeAll: () =>
    request<BulkActionResponse>("/api/v1/downloads/resume-all", { method: "POST" }),

  getQueue: () => request<QueueDTO>("/api/v1/queue"),

  getSettings: () => request<SettingsDTO>("/api/v1/settings"),

  updateSettings: (payload: SettingsUpdateRequest) =>
    request<SettingsDTO>("/api/v1/settings", { method: "PUT", body: payload }),

  getBrowserStatus: () => request<BrowserStatusDTO>("/api/v1/browser/status"),

  getStatistics: () => request<StatisticsDTO>("/api/v1/statistics"),

  getDiagnostics: (tokenOverride?: string | null) =>
    request<DiagnosticsDTO>("/api/v1/diagnostics", { tokenOverride }),
};
