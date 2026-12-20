-- Advance Grok Production Migration 0011: Batch 11 (R15-F51 to R15-F55, Issue #7)
-- Real SQLite schema with IF NOT EXISTS, composite tenant_id indexes, optimistic version column, and UNIQUE(tenant_id, idempotency_key)

CREATE TABLE IF NOT EXISTS advance_grok_robots_compliance_gates_f51 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  target_domain TEXT NOT NULL,
  target_path TEXT NOT NULL,
  allowed INTEGER NOT NULL DEFAULT 0,
  enforced_rps REAL NOT NULL,
  human_auth_required INTEGER NOT NULL DEFAULT 0,
  gate_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f51_tenant_created
  ON advance_grok_robots_compliance_gates_f51 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f51_tenant_domain
  ON advance_grok_robots_compliance_gates_f51 (tenant_id, target_domain);

CREATE TABLE IF NOT EXISTS advance_grok_encrypted_profile_vaults_f52 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  profile_key TEXT NOT NULL,
  kms_key_id TEXT NOT NULL,
  vault_ciphertext_b64 TEXT NOT NULL,
  hydrate_latency_ms REAL NOT NULL,
  reauth_hook_triggered INTEGER NOT NULL DEFAULT 0,
  profile_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f52_tenant_created
  ON advance_grok_encrypted_profile_vaults_f52 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f52_tenant_profile
  ON advance_grok_encrypted_profile_vaults_f52 (tenant_id, profile_key);

CREATE TABLE IF NOT EXISTS advance_grok_zod_extractions_f53 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  extraction_key TEXT NOT NULL,
  pages_fetched INTEGER NOT NULL,
  items_extracted INTEGER NOT NULL,
  schema_validity_ratio REAL NOT NULL,
  pii_redactions_count INTEGER NOT NULL DEFAULT 0,
  extraction_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f53_tenant_created
  ON advance_grok_zod_extractions_f53 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f53_tenant_key
  ON advance_grok_zod_extractions_f53 (tenant_id, extraction_key);

CREATE TABLE IF NOT EXISTS advance_grok_shadow_dom_bridges_f54 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  erp_origin TEXT NOT NULL,
  frames_pierced INTEGER NOT NULL,
  canvas_crops_count INTEGER NOT NULL DEFAULT 0,
  resolve_success_rate REAL NOT NULL,
  bridge_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f54_tenant_created
  ON advance_grok_shadow_dom_bridges_f54 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f54_tenant_origin
  ON advance_grok_shadow_dom_bridges_f54 (tenant_id, erp_origin);

CREATE TABLE IF NOT EXISTS advance_grok_destructive_guardrails_f55 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  target_url TEXT NOT NULL,
  cta_label TEXT NOT NULL,
  risk_category TEXT NOT NULL,
  risk_score REAL NOT NULL,
  blocked INTEGER NOT NULL DEFAULT 1,
  hitl_confirm_required INTEGER NOT NULL DEFAULT 1,
  guardrail_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f55_tenant_created
  ON advance_grok_destructive_guardrails_f55 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f55_tenant_risk
  ON advance_grok_destructive_guardrails_f55 (tenant_id, risk_category);
