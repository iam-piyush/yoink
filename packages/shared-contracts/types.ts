/**
 * Shared TypeScript contracts for Yoink REST API v1, WebSocket events,
 * and Chrome Native Messaging v1.0. Keep aligned with apps/backend Pydantic schemas.
 */

export type DownloadState =
  | "PENDING"
  | "QUEUED"
  | "PROBING"
  | "DOWNLOADING"
  | "PAUSING"
  | "PAUSED"
  | "ASSEMBLING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export type DownloadCategory =
  | "documents"
  | "videos"
  | "music"
  | "archives"
  | "software"
  | "images"
  | "other";

export type ConflictPolicy = "rename" | "skip" | "overwrite";
export type DownloadSource = "web" | "extension" | "api" | "cli";
export type SegmentState = "PENDING" | "ACTIVE" | "PAUSED" | "COMPLETED" | "FAILED";
export type InterceptionMode = "always" | "ask" | "browser" | "paused";

export interface DownloadSegmentDTO {
  id: number;
  segment_index: number;
  start_byte: number;
  end_byte: number | null;
  downloaded_bytes: number;
  state: SegmentState;
  retry_count: number;
  last_error: string | null;
  updated_at: string;
}

export interface DownloadEventDTO {
  id: number;
  event_type: string;
  message: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface DownloadDTO {
  id: string;
  display_url: string;
  domain: string;
  filename: string;
  target_dir: string;
  final_path: string | null;
  category: DownloadCategory;
  state: DownloadState;
  priority: number;
  queue_order: number;
  total_bytes: number | null;
  downloaded_bytes: number;
  progress_percent: number | null;
  current_speed_bps: number;
  avg_speed_bps: number;
  eta_seconds: number | null;
  active_connections: number;
  supports_range: boolean | null;
  etag: string | null;
  last_modified: string | null;
  content_type: string | null;
  expected_sha256: string | null;
  actual_sha256: string | null;
  checksum_verified: boolean | null;
  checksum_source?: "user" | "server_header" | null;
  error_code: string | null;
  error_message: string | null;
  retryable: boolean;
  retry_count: number;
  max_retries: number;
  max_connections: number;
  speed_limit_bps: number | null;
  conflict_policy: ConflictPolicy;
  header_names: string[];
  source: DownloadSource;
  scheduled_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  segments?: DownloadSegmentDTO[];
  events?: DownloadEventDTO[];
}

export interface ApiErrorDTO {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface NativeRequestEnvelope<TPayload = Record<string, unknown>> {
  protocol_version: "1.0";
  request_id: string;
  type:
    | "ping"
    | "get_status"
    | "enqueue_download"
    | "get_recent_downloads"
    | "open_dashboard";
  payload: TPayload;
}

export interface NativeResponseEnvelope<TData = Record<string, unknown>> {
  protocol_version: "1.0";
  request_id: string;
  ok: boolean;
  data: TData | null;
  error: { code: string; message: string } | null;
}

export interface EnqueueDownloadPayload {
  url: string;
  filename?: string | null;
  mime_type?: string | null;
  referrer?: string | null;
  total_bytes?: number | null;
  content_disposition?: string | null;
  source: "extension";
}
