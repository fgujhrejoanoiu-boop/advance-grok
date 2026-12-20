-- Advance Grok Production Migration 0012: Batch 12 (R15-F56 to R15-F60, Issue #7)
-- Real SQLite schema with IF NOT EXISTS, composite tenant_id indexes, optimistic version column, and UNIQUE(tenant_id, idempotency_key)

CREATE TABLE IF NOT EXISTS advance_grok_cross_browser_qa_matrix_f56 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  target_url TEXT NOT NULL,
  engines_count INTEGER NOT NULL,
  total_duration_ms REAL NOT NULL,
  regressions_found INTEGER NOT NULL DEFAULT 0,
  font_lock_hash TEXT NOT NULL,
  matrix_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f56_tenant_created
  ON advance_grok_cross_browser_qa_matrix_f56 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f56_tenant_url
  ON advance_grok_cross_browser_qa_matrix_f56 (tenant_id, target_url);

CREATE TABLE IF NOT EXISTS advance_grok_speculative_cdp_loops_f57 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  session_id TEXT NOT NULL,
  batch_size INTEGER NOT NULL,
  median_step_ms REAL NOT NULL,
  dom_mismatch_rolled_back INTEGER NOT NULL DEFAULT 0,
  loop_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f57_tenant_created
  ON advance_grok_speculative_cdp_loops_f57 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f57_tenant_session
  ON advance_grok_speculative_cdp_loops_f57 (tenant_id, session_id);

CREATE TABLE IF NOT EXISTS advance_grok_hardware_mfa_brokers_f58 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  account_ref TEXT NOT NULL,
  mfa_method TEXT NOT NULL,
  seed_ciphertext_b64 TEXT NOT NULL,
  hitl_handoff_required INTEGER NOT NULL DEFAULT 0,
  mfa_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f58_tenant_created
  ON advance_grok_hardware_mfa_brokers_f58 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f58_tenant_account
  ON advance_grok_hardware_mfa_brokers_f58 (tenant_id, account_ref);

CREATE TABLE IF NOT EXISTS advance_grok_sovereign_local_vlm_f59 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  appliance_id TEXT NOT NULL,
  model_tier TEXT NOT NULL,
  air_gapped_verified INTEGER NOT NULL DEFAULT 1,
  webarena_score REAL NOT NULL,
  vlm_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f59_tenant_created
  ON advance_grok_sovereign_local_vlm_f59 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f59_tenant_appliance
  ON advance_grok_sovereign_local_vlm_f59 (tenant_id, appliance_id);

CREATE TABLE IF NOT EXISTS advance_grok_s3_browser_checkpoints_f60 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  vm_id TEXT NOT NULL,
  s3_object_key TEXT NOT NULL,
  snapshot_ciphertext_b64 TEXT NOT NULL,
  wake_latency_ms REAL NOT NULL,
  auth_refresh_hook_triggered INTEGER NOT NULL DEFAULT 0,
  checkpoint_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f60_tenant_created
  ON advance_grok_s3_browser_checkpoints_f60 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f60_tenant_vm
  ON advance_grok_s3_browser_checkpoints_f60 (tenant_id, vm_id);
