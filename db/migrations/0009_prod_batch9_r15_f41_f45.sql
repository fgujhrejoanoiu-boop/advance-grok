-- Advance Grok Production Migration 0009: Batch 9 (R15-F41 to R15-F45, Issue #7)
-- Real SQLite schema with IF NOT EXISTS, composite tenant_id indexes, optimistic version column, and UNIQUE(tenant_id, idempotency_key)

CREATE TABLE IF NOT EXISTS advance_grok_axtree_grounding_runs_f41 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  page_url TEXT NOT NULL,
  grounding_mode TEXT NOT NULL,
  vlm_invoked INTEGER NOT NULL DEFAULT 0,
  pii_redactions_count INTEGER NOT NULL DEFAULT 0,
  step_latency_ms REAL NOT NULL,
  grounding_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f41_tenant_created
  ON advance_grok_axtree_grounding_runs_f41 (tenant_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS advance_grok_action_graph_replays_f42 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  portal_key TEXT NOT NULL,
  dag_sha256 TEXT NOT NULL,
  cache_hit INTEGER NOT NULL DEFAULT 1,
  zero_llm_replay_ratio REAL NOT NULL,
  replay_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f42_tenant_created
  ON advance_grok_action_graph_replays_f42 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f42_tenant_portal
  ON advance_grok_action_graph_replays_f42 (tenant_id, portal_key);

CREATE TABLE IF NOT EXISTS advance_grok_selector_auto_repairs_f43 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  broken_selector TEXT NOT NULL,
  repaired_selector TEXT NOT NULL,
  confidence_score REAL NOT NULL,
  pre_click_assert_passed INTEGER NOT NULL DEFAULT 1,
  repair_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f43_tenant_created
  ON advance_grok_selector_auto_repairs_f43 (tenant_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS advance_grok_microvm_chromium_leases_f44 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  isolation_profile TEXT NOT NULL,
  wake_latency_ms REAL NOT NULL,
  cdp_endpoint_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f44_tenant_created
  ON advance_grok_microvm_chromium_leases_f44 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f44_tenant_snapshot
  ON advance_grok_microvm_chromium_leases_f44 (tenant_id, snapshot_id);

CREATE TABLE IF NOT EXISTS advance_grok_blind_fill_injections_f45 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  secret_ref TEXT NOT NULL,
  target_origin TEXT NOT NULL,
  vault_ciphertext_b64 TEXT NOT NULL,
  injection_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f45_tenant_created
  ON advance_grok_blind_fill_injections_f45 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f45_tenant_ref
  ON advance_grok_blind_fill_injections_f45 (tenant_id, secret_ref);
