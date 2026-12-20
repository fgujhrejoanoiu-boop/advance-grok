-- Advance Grok Production Migration 0010: Batch 10 (R15-F46 to R15-F50, Issue #7)
-- Real SQLite schema with IF NOT EXISTS, composite tenant_id indexes, optimistic version column, and UNIQUE(tenant_id, idempotency_key)

CREATE TABLE IF NOT EXISTS advance_grok_webrtc_hitl_takeovers_f46 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  session_id TEXT NOT NULL,
  operator_id TEXT NOT NULL,
  operator_role TEXT NOT NULL,
  attach_latency_ms REAL NOT NULL,
  sla_timeout_alert INTEGER NOT NULL DEFAULT 0,
  handback_token_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f46_tenant_created
  ON advance_grok_webrtc_hitl_takeovers_f46 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f46_tenant_session
  ON advance_grok_webrtc_hitl_takeovers_f46 (tenant_id, session_id);

CREATE TABLE IF NOT EXISTS advance_grok_signed_action_proofs_f47 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  run_id TEXT NOT NULL,
  merkle_root_sha256 TEXT NOT NULL,
  ed25519_signature_b64 TEXT NOT NULL,
  public_key_spki_b64 TEXT NOT NULL,
  keyframe_count INTEGER NOT NULL DEFAULT 0,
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

CREATE INDEX IF NOT EXISTS idx_f47_tenant_created
  ON advance_grok_signed_action_proofs_f47 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f47_tenant_run
  ON advance_grok_signed_action_proofs_f47 (tenant_id, run_id);

CREATE TABLE IF NOT EXISTS advance_grok_tab_extraction_swarms_f48 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  swarm_key TEXT NOT NULL,
  tab_count INTEGER NOT NULL,
  concurrency_cap INTEGER NOT NULL,
  estimated_speedup REAL NOT NULL,
  cookie_jail_hash TEXT NOT NULL,
  swarm_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f48_tenant_created
  ON advance_grok_tab_extraction_swarms_f48 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f48_tenant_swarm
  ON advance_grok_tab_extraction_swarms_f48 (tenant_id, swarm_key);

CREATE TABLE IF NOT EXISTS advance_grok_visual_qa_runs_f49 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  staging_origin TEXT NOT NULL,
  pages_visited INTEGER NOT NULL,
  bugs_found INTEGER NOT NULL,
  dedup_dom_hashes INTEGER NOT NULL,
  qa_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f49_tenant_created
  ON advance_grok_visual_qa_runs_f49 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f49_tenant_origin
  ON advance_grok_visual_qa_runs_f49 (tenant_id, staging_origin);

CREATE TABLE IF NOT EXISTS advance_grok_har_api_promotions_f50 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  app_origin TEXT NOT NULL,
  discovered_endpoints INTEGER NOT NULL,
  promoted_read_ratio REAL NOT NULL,
  secrets_stripped_count INTEGER NOT NULL DEFAULT 0,
  promotion_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f50_tenant_created
  ON advance_grok_har_api_promotions_f50 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f50_tenant_origin
  ON advance_grok_har_api_promotions_f50 (tenant_id, app_origin);
