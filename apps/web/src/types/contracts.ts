/**
 * Yoink Web Dashboard API & WebSocket contracts.
 * Strictly aligned with apps/backend/yoink/api/schemas.py and doctor.py.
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
  segments?: DownloadSegmentDTO[] | null;
  events?: DownloadEventDTO[] | null;
}

export interface CreateDownloadRequest {
  url: string;
  filename?: string | null;
  category?: DownloadCategory | null;
  priority?: number;
  max_connections?: number | null;
  max_retries?: number | null;
  speed_limit_bps?: number | null;
  conflict_policy?: ConflictPolicy | null;
  expected_sha256?: string | null;
  headers?: Record<string, string> | null;
  source: "web";
  scheduled_at?: string | null;
  start_paused?: boolean;
  allow_duplicate?: boolean;
  mime_type?: string | null;
  content_disposition?: string | null;
}

export interface BulkActionResponse {
  affected_ids: string[];
  count: number;
}

export interface OpenFileResponse {
  opened: boolean;
  download_id: string;
}

export interface QueueDTO {
  max_concurrent_downloads: number;
  active_count: number;
  queued_count: number;
  paused_count: number;
  aggregate_speed_bps: number;
  active: DownloadDTO[];
  queued: DownloadDTO[];
  paused: DownloadDTO[];
}

export interface HealthDTO {
  status: "ok";
  version: string;
  api_version: string;
}

export interface BrowserStatusDTO {
  connected: boolean;
  last_heartbeat_at: string | null;
  extension_version: string | null;
  browser_name: string | null;
  mode: InterceptionMode;
  native_host_connected: boolean;
}

export interface CategoryStatDTO {
  category: string;
  count: number;
  total_bytes: number;
}

export interface DiskStatDTO {
  total_bytes: number;
  used_bytes: number;
  free_bytes: number;
}

export interface SpeedSampleDTO {
  recorded_at: string;
  aggregate_speed_bps: number;
  active_count: number;
}

export interface StatisticsDTO {
  total_downloads: number;
  counts_by_state: Record<string, number>;
  active_downloads: number;
  current_speed_bps: number;
  average_completed_speed_bps: number;
  total_completed_bytes: number;
  total_downloaded_bytes: number;
  categories: CategoryStatDTO[];
  disk: DiskStatDTO;
  speed_history: SpeedSampleDTO[];
}

export interface DiagnosticsDirectoryInfo {
  path_configured: boolean;
  exists: boolean;
  writable: boolean;
  mode: string | null;
  free_bytes: number | null;
}

export interface NativeManifestCheck {
  browser: string;
  exists: boolean;
  valid: boolean;
  origin_count: number;
}

export interface DiagnosticsDTO {
  version: string;
  api_version: string;
  python_version: string;
  platform: string;
  loopback_only: boolean;
  bind_host: string;
  bind_port: number;
  allow_private_network: boolean;
  extension_id_configured: boolean;
  browser_connected: boolean;
  auth_token: {
    present: boolean;
    mode: string | null;
    is_symlink?: boolean;
  };
  database: {
    exists: boolean;
    mode: string | null;
    journal_mode: string;
    wal_mode?: string | null;
    shm_mode?: string | null;
  };
  directories: {
    data_dir: DiagnosticsDirectoryInfo;
    download_dir: DiagnosticsDirectoryInfo;
    temp_dir: DiagnosticsDirectoryInfo;
  };
  native_manifests?: NativeManifestCheck[];
  counts_by_state: Record<string, number>;
  warnings: string[];
}

/**
 * Exactly the 11 writable keys permitted by PUT /api/v1/settings (extra="forbid").
 */
export interface SettingsUpdateRequest {
  max_concurrent_downloads?: number;
  max_connections_per_download?: number;
  global_speed_limit_bps?: number;
  min_segment_size_bytes?: number;
  max_file_size_bytes?: number;
  min_free_disk_bytes?: number;
  max_retries?: number;
  default_conflict_policy?: ConflictPolicy;
  custom_category_dirs?: Record<string, string>;
  interception_mode?: InterceptionMode;
  auto_categorize?: boolean;
}

export interface SettingsDTO {
  max_concurrent_downloads: number;
  max_connections_per_download: number;
  global_speed_limit_bps: number;
  min_segment_size_bytes: number;
  max_file_size_bytes: number;
  min_free_disk_bytes: number;
  max_retries: number;
  default_conflict_policy: ConflictPolicy;
  custom_category_dirs: Record<string, string>;
  interception_mode: InterceptionMode;
  auto_categorize: boolean;
  // Read-only server-startup configuration
  download_dir: string;
  allow_private_network: boolean;
  extension_id: string | null;
  bind_host: string;
  bind_port: number;
}

export type ServerEventType =
  | "auth_ok"
  | "pong"
  | "snapshot"
  | "download.created"
  | "download.updated"
  | "download.progress_batch"
  | "download.completed"
  | "download.failed"
  | "download.removed"
  | "queue.updated"
  | "settings.updated"
  | "browser.status";

export interface ServerEventEnvelope<TData = Record<string, unknown>> {
  type: ServerEventType;
  timestamp: string;
  data: TData;
}

export interface ProgressBatchItem {
  id: string;
  state?: DownloadState;
  downloaded_bytes?: number;
  total_bytes?: number | null;
  progress_percent?: number | null;
  current_speed_bps?: number;
  avg_speed_bps?: number;
  eta_seconds?: number | null;
  active_connections?: number;
  segments?: DownloadSegmentDTO[];
}
