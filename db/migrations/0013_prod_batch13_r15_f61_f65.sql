-- Advance Grok Production Migration 0013: Batch 13 (R15-F61 to R15-F65, Issue #7)
-- Real SQLite schema with IF NOT EXISTS, composite tenant_id indexes, optimistic version column, and UNIQUE(tenant_id, idempotency_key)

CREATE TABLE IF NOT EXISTS advance_grok_cost_circuit_breakers_f61 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  session_id TEXT NOT NULL,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  proxy_gb_used REAL NOT NULL DEFAULT 0,
  browser_min_used REAL NOT NULL DEFAULT 0,
  cap_tripped INTEGER NOT NULL DEFAULT 0,
  checkpoint_id TEXT,
  breaker_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f61_tenant_created
  ON advance_grok_cost_circuit_breakers_f61 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f61_tenant_session
  ON advance_grok_cost_circuit_breakers_f61 (tenant_id, session_id);

CREATE TABLE IF NOT EXISTS advance_grok_cdp_cloud_grid_f62 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  client_sdk TEXT NOT NULL,
  wss_endpoint TEXT NOT NULL,
  mtls_fingerprint_sha256 TEXT NOT NULL,
  reconnect_count INTEGER NOT NULL DEFAULT 0,
  grid_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f62_tenant_created
  ON advance_grok_cdp_cloud_grid_f62 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f62_tenant_sdk
  ON advance_grok_cdp_cloud_grid_f62 (tenant_id, client_sdk);

CREATE TABLE IF NOT EXISTS advance_grok_malware_quarantine_f63 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  file_name TEXT NOT NULL,
  direction TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  threat_detected INTEGER NOT NULL DEFAULT 0,
  cdr_sanitized INTEGER NOT NULL DEFAULT 0,
  quarantine_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f63_tenant_created
  ON advance_grok_malware_quarantine_f63 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f63_tenant_sha256
  ON advance_grok_malware_quarantine_f63 (tenant_id, file_sha256);

CREATE TABLE IF NOT EXISTS advance_grok_wcag_keyboard_auditor_f64 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  target_url TEXT NOT NULL,
  wcag_level TEXT NOT NULL,
  keyboard_traps_found INTEGER NOT NULL DEFAULT 0,
  aria_violations_found INTEGER NOT NULL DEFAULT 0,
  audit_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f64_tenant_created
  ON advance_grok_wcag_keyboard_auditor_f64 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f64_tenant_url
  ON advance_grok_wcag_keyboard_auditor_f64 (tenant_id, target_url);

CREATE TABLE IF NOT EXISTS advance_grok_nl_playwright_ci_gen_f65 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  repo_slug TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  preview_url TEXT NOT NULL,
  flake_reduction_pct REAL NOT NULL DEFAULT 0,
  strict_diff_enforced INTEGER NOT NULL DEFAULT 1,
  spec_sha256 TEXT NOT NULL,
  ci_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f65_tenant_created
  ON advance_grok_nl_playwright_ci_gen_f65 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f65_tenant_repo
  ON advance_grok_nl_playwright_ci_gen_f65 (tenant_id, repo_slug, pr_number);
