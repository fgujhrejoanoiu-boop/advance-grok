-- Batch 1 Production Migration: R15-F01 through R15-F05
-- Real SQLite DDL with IF NOT EXISTS, composite tenant_id indexes, optimistic locking (version),
-- cascading child checkpoints, and immutable usage ledger.

CREATE TABLE IF NOT EXISTS advance_grok_core_f01_state_f01 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f01_tenant_updated ON advance_grok_core_f01_state_f01(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS advance_grok_core_f02_state_f02 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  input_hash TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f02_tenant_updated ON advance_grok_core_f02_state_f02(tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_f02_tenant_input_hash ON advance_grok_core_f02_state_f02(tenant_id, input_hash);

CREATE TABLE IF NOT EXISTS advance_grok_core_f03_state_f03 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  lamport_clock INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  encrypted_blob_json TEXT NOT NULL,
  prev_checksum TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  degraded_fallback_used INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_f03_tenant_updated ON advance_grok_core_f03_state_f03(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS advance_grok_core_f04_state_f04 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  handoff_status TEXT NOT NULL,
  confidence_score REAL NOT NULL DEFAULT 0,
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
CREATE INDEX IF NOT EXISTS idx_f04_tenant_updated ON advance_grok_core_f04_state_f04(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS advance_grok_core_f05_state_f05 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  selector_signature TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f05_tenant_updated ON advance_grok_core_f05_state_f05(tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS advance_grok_f01_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  state_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  checksum TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (state_id) REFERENCES advance_grok_core_f01_state_f01(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_f01_checkpoints_state ON advance_grok_f01_checkpoints(state_id, step_index);

CREATE TABLE IF NOT EXISTS advance_grok_usage_ledger (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  units INTEGER NOT NULL CHECK (units >= 0),
  latency_ms REAL NOT NULL CHECK (latency_ms >= 0),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_ledger_tenant_feature ON advance_grok_usage_ledger(tenant_id, feature_id, created_at DESC);
