export interface ErrorPayload {
  code: string
  message: string
  field?: string
  retryAfter?: number
  retryable?: boolean
  stage?: string
}

export type SessionStatus = 'missing' | 'unverified' | 'valid' | 'expired'
export type MapAuthorization = 'pending' | 'ready' | 'failed'

export interface AuthState {
  authenticated: boolean
  username: string | null
  sessionStatus: SessionStatus
  mapAuthorization: MapAuthorization
  mapAuthorizationError: ErrorPayload | null
  mapTokenExpiresAt: number | null
  notice: 'SESSION_EXPIRED' | null
}

export interface LogFileInfo {
  name: string
  bytes: number
  mtimeMs: number
  active: boolean
}

export interface LoggingState {
  enabled: boolean
  healthy: boolean
  message: string | null
  logDir: string
  rotationBytes: number
  retentionDays: number
  recordCount: number
  totalBytes: number
  files: LogFileInfo[]
  updatedAt: string | null
  currentFile: string | null
}

export interface LogEvent {
  ts: string
  schemaVersion: number
  level: 'DEBUG' | 'INFO' | 'WARN' | 'ERROR'
  runId: string
  flowId: string | null
  jobId: string | null
  scope: string
  event: string
  elapsedMs: number | null
  result: string | null
  errorCode: string | null
  [key: string]: unknown
}

export interface Destination {
  id: string
  name: string
  path: string
  isDefault: boolean
  addedAt: string
  available: boolean
}

export type BasemapCrs = 'WGS84' | 'CGCS2000' | 'GCJ02'

export interface BasemapLayer {
  id: 'base' | 'label'
  urlTemplate: string
}

export interface BasemapProvider {
  id: 'tianditu-vector' | 'tianditu-image' | 'osm'
  name: string
  description: string
  attribution: string
  crs: BasemapCrs
  minZoom: number
  maxZoom: number
  requiresKey: boolean
  keyConfigured: boolean
  available: boolean
  unavailableReason: string | null
  layers: BasemapLayer[]
}

export interface BasemapCatalog {
  defaultProviderId: string
  providers: BasemapProvider[]
}

export interface Limits {
  minAreaDeg2: number
  maxRoots: number
  maxExpectedWmsRequests: number
  maxQps: number
  defaultQps: number
  defaultSize: number
  defaultRetries: number
  defaultZooms: [number, number]
}

export interface WorkbenchMeta {
  dataDir: string
  workspacesDir: string
  exportsDir: string
  logDir: string
  destinations: Destination[]
  basemaps: BasemapCatalog
  limits: Limits
}

export interface BBox {
  minLng: number
  minLat: number
  maxLng: number
  maxLat: number
}

export type OutputFormat = 'drone-pack' | 'mbtiles' | 'workspace-only'

export interface OutputSpec {
  format: OutputFormat
  name: string
  version: string
  keepWorkspace: boolean
  zooms: [number, number]
  style?: { fill: string; stroke: string; strokeWidth: number }
}

export type JobStatus =
  | 'queued'
  | 'authorizing'
  | 'fetching'
  | 'exporting'
  | 'verifying'
  | 'completed'
  | 'completed_empty'
  | 'fetch_failed'
  | 'export_failed'
  | 'failed'
  | 'cancelling'
  | 'cancelled'
  | 'interrupted'

export interface JobOutput {
  kind: 'drone-pack' | 'mbtiles' | 'workspace'
  path: string
  fileName: string
  bytes: number
  tiles?: number
  sha256?: string
  version?: string
  zooms?: [number, number]
  totalUncompressedBytes?: number
  files?: number
  warnings?: string[]
}

export interface JobRecord {
  version: 1
  id: string
  createdAt: string
  updatedAt: string
  startedAt: string | null
  finishedAt: string | null
  status: JobStatus
  previousStatus: JobStatus | null
  attempt: number
  bbox: BBox
  qps: number
  size: number
  retries: number
  outputSpec: OutputSpec
  destinationId: string
  outputRoot: string
  workspacePath: string
  workspaceDeleted: boolean
  resumedFrom: string | null
  fetch: {
    state: 'pending' | 'running' | 'complete' | 'failed' | 'cancelled'
    done: number
    total: number
    rootsWithData: number
    rootsEmpty: number
    cells: number
    actualHttpRequests: number
    retries: number
    rootAttempts: number
    updatedAt: number | null
  }
  export: {
    state: 'skipped' | 'pending' | 'running' | 'verifying' | 'complete' | 'failed' | 'empty' | 'cancelled'
    scanned: number
    planned: number
    tilesDone: number
    bytesWritten: number
    verifyDone: number
    verifyTotal: number
    updatedAt: number | null
    result: JobOutput | null
  }
  error: ErrorPayload | null
  errorPhase: 'fetch' | 'export' | null
}

export interface WorkspaceInfo {
  file: string
  path: string
  name: string
  state: string
  source: string
  roots: number
  cells: number
  rootChecks: { hasData: number; empty: number; failed: number; total: number }
  createdAt: string
}

export interface ViewState {
  center: [number, number]
  zoom: number
}

export interface DraftState {
  bbox: BBox | null
  view: ViewState
  providerId: string
  format: OutputFormat
  name: string
  keepWorkspace: boolean
  destinationId: string
  zooms: [number, number]
  qps: number
  size: number
  retries: number
}
