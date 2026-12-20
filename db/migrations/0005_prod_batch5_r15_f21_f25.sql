-- Batch 5 Production Migration: R15-F21 .. R15-F25 (Issue #6)
-- Real SQLite tables with IF NOT EXISTS, composite tenant_id indexes, optimistic locking (version),
-- idempotency deduplication (UNIQUE(tenant_id, idempotency_key)), and SHA-256 audit chains.

-- R15-F21: Edge Caching, Streaming & Latency Optimization
CREATE TABLE IF NOT EXISTS advance_grok_perf_benchmark_runs_f21 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  cache_namespace TEXT NOT NULL,
  baseline_p95_ms REAL NOT NULL,
  optimized_p95_ms REAL NOT NULL,
  reduction_pct REAL NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  prev_checksum TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  degraded_fallback_used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_f21_tenant_created ON advance_grok_perf_benchmark_runs_f21 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f21_tenant_ns ON advance_grok_perf_benchmark_runs_f21 (tenant_id, cache_namespace);

-- R15-F22: R11 CRDT Multiplayer Co-Editing & Presence
CREATE TABLE IF NOT EXISTS advance_grok_collab_crdt_snapshots_f22 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  state_vector_json TEXT NOT NULL,
  crdt_state_json TEXT NOT NULL,
  snapshot_digest TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  prev_checksum TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  degraded_fallback_used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_f22_tenant_created ON advance_grok_collab_crdt_snapshots_f22 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f22_tenant_doc ON advance_grok_collab_crdt_snapshots_f22 (tenant_id, doc_id);

CREATE TABLE IF NOT EXISTS advance_grok_f22_presence_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  editor_id TEXT NOT NULL,
  cursor_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, doc_id, editor_id),
  FOREIGN KEY (snapshot_id) REFERENCES advance_grok_collab_crdt_snapshots_f22(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_f22_presence_doc ON advance_grok_f22_presence_sessions (tenant_id, doc_id, expires_at);

-- R15-F23: R37 Embedded Analytics & Executive Dashboards
CREATE TABLE IF NOT EXISTS advance_grok_report_schedules_f23 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  dashboard_id TEXT NOT NULL,
  schedule_cron TEXT NOT NULL,
  key_id TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  prev_checksum TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  degraded_fallback_used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_f23_tenant_created ON advance_grok_report_schedules_f23 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f23_tenant_dash ON advance_grok_report_schedules_f23 (tenant_id, dashboard_id);

-- R15-F24: R01 Deterministic PDF & Branded Report Export
CREATE TABLE IF NOT EXISTS advance_grok_document_export_jobs_f24 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  renderer TEXT NOT NULL,
  pdfa_profile TEXT NOT NULL DEFAULT 'PDF/A-1b',
  artifact_sha256 TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  prev_checksum TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  degraded_fallback_used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_f24_tenant_created ON advance_grok_document_export_jobs_f24 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f24_tenant_sha ON advance_grok_document_export_jobs_f24 (tenant_id, artifact_sha256);

-- R15-F25: R16 Feature Flags & Controlled Rollout SDK
CREATE TABLE IF NOT EXISTS advance_grok_experiment_assignments_f25 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  flag_key TEXT NOT NULL,
  rollout_pct INTEGER NOT NULL DEFAULT 0,
  salt TEXT NOT NULL,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  prev_checksum TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  degraded_fallback_used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_f25_tenant_created ON advance_grok_experiment_assignments_f25 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f25_tenant_flag ON advance_grok_experiment_assignments_f25 (tenant_id, flag_key);
