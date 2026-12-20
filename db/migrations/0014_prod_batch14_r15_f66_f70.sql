-- Advance Grok Production Migration 0014: Batch 14 (R15-F66 to R15-F70, Issue #7)
-- Real SQLite schema with IF NOT EXISTS, composite tenant_id indexes, optimistic version column, and UNIQUE(tenant_id, idempotency_key)

CREATE TABLE IF NOT EXISTS advance_grok_geo_egress_f66 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  region_code TEXT NOT NULL,
  static_egress_ip TEXT NOT NULL,
  wireguard_pubkey TEXT NOT NULL,
  vpc_nat_direct INTEGER NOT NULL DEFAULT 1,
  handshake_latency_ms REAL NOT NULL,
  egress_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f66_tenant_created
  ON advance_grok_geo_egress_f66 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f66_tenant_region
  ON advance_grok_geo_egress_f66 (tenant_id, region_code);

CREATE TABLE IF NOT EXISTS advance_grok_dom_idle_sync_f67 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  session_id TEXT NOT NULL,
  target_url TEXT NOT NULL,
  mutations_observed INTEGER NOT NULL DEFAULT 0,
  ignored_heartbeat_count INTEGER NOT NULL DEFAULT 0,
  quiescence_ms REAL NOT NULL,
  sync_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f67_tenant_created
  ON advance_grok_dom_idle_sync_f67 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f67_tenant_session
  ON advance_grok_dom_idle_sync_f67 (tenant_id, session_id);

CREATE TABLE IF NOT EXISTS advance_grok_legacy_form_rpa_f68 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  portal_name TEXT NOT NULL,
  step_count INTEGER NOT NULL,
  pii_ciphertext_b64 TEXT NOT NULL,
  inline_errors_parsed INTEGER NOT NULL DEFAULT 0,
  dag_sha256 TEXT NOT NULL,
  rpa_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f68_tenant_created
  ON advance_grok_legacy_form_rpa_f68 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f68_tenant_portal
  ON advance_grok_legacy_form_rpa_f68 (tenant_id, portal_name);

CREATE TABLE IF NOT EXISTS advance_grok_cross_site_idempotency_f69 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  target_origin TEXT NOT NULL,
  action_hash TEXT NOT NULL,
  duplicate_blocked INTEGER NOT NULL DEFAULT 0,
  hitl_f46_paused INTEGER NOT NULL DEFAULT 0,
  confirmation_verified INTEGER NOT NULL DEFAULT 0,
  guard_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f69_tenant_created
  ON advance_grok_cross_site_idempotency_f69 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f69_tenant_action
  ON advance_grok_cross_site_idempotency_f69 (tenant_id, target_origin, action_hash);

CREATE TABLE IF NOT EXISTS advance_grok_mcp_browser_server_v2_f70 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  transport_mode TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  target_domain TEXT NOT NULL,
  dispatch_latency_ms REAL NOT NULL,
  f72_sanitized INTEGER NOT NULL DEFAULT 1,
  mcp_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f70_tenant_created
  ON advance_grok_mcp_browser_server_v2_f70 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f70_tenant_tool
  ON advance_grok_mcp_browser_server_v2_f70 (tenant_id, tool_name);
