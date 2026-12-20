-- Advance Grok Production Migration 0016: Batch 16 (R15-F76 to R15-F80, Issue #7)
-- Real SQLite schema with IF NOT EXISTS, composite tenant_id indexes, optimistic version column, and UNIQUE(tenant_id, idempotency_key)

CREATE TABLE IF NOT EXISTS advance_grok_session_vault_f76 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  session_id TEXT NOT NULL,
  compliance_regime TEXT NOT NULL,
  retention_years INTEGER NOT NULL DEFAULT 7,
  storage_tier TEXT NOT NULL,
  encrypted_worm_b64 TEXT NOT NULL,
  siem_dispatched INTEGER NOT NULL DEFAULT 1,
  worm_proof_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f76_tenant_created
  ON advance_grok_session_vault_f76 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f76_tenant_session
  ON advance_grok_session_vault_f76 (tenant_id, session_id);

CREATE TABLE IF NOT EXISTS advance_grok_har_eval_harness_f77 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  suite_name TEXT NOT NULL,
  task_count INTEGER NOT NULL,
  pass_rate_pct REAL NOT NULL,
  duration_seconds REAL NOT NULL,
  frozen_clock_iso TEXT NOT NULL,
  eval_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f77_tenant_created
  ON advance_grok_har_eval_harness_f77 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f77_tenant_suite
  ON advance_grok_har_eval_harness_f77 (tenant_id, suite_name);

CREATE TABLE IF NOT EXISTS advance_grok_snapshot_optimizer_f78 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  pool_name TEXT NOT NULL,
  target_warm_vms INTEGER NOT NULL,
  burst_buffer_vms INTEGER NOT NULL,
  fleet_utilization_pct REAL NOT NULL,
  wake_latency_ms REAL NOT NULL,
  optimizer_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f78_tenant_created
  ON advance_grok_snapshot_optimizer_f78 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f78_tenant_pool
  ON advance_grok_snapshot_optimizer_f78 (tenant_id, pool_name);

CREATE TABLE IF NOT EXISTS advance_grok_open_weight_models_f79 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  model_id TEXT NOT NULL,
  quantization TEXT NOT NULL,
  grounding_accuracy_pct REAL NOT NULL,
  p95_latency_ms REAL NOT NULL,
  benchmark_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f79_tenant_created
  ON advance_grok_open_weight_models_f79 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f79_tenant_model
  ON advance_grok_open_weight_models_f79 (tenant_id, model_id);

CREATE TABLE IF NOT EXISTS advance_grok_nl_ai_execution_f80 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  goal_summary TEXT NOT NULL,
  planned_steps INTEGER NOT NULL,
  guardrail_status TEXT NOT NULL,
  execution_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f80_tenant_created
  ON advance_grok_nl_ai_execution_f80 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f80_tenant_status
  ON advance_grok_nl_ai_execution_f80 (tenant_id, status);
