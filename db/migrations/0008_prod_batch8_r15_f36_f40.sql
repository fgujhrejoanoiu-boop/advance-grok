-- Advance Grok Production Migration 0008: Batch 8 (R15-F36 to R15-F40)
-- Real SQLite schema with IF NOT EXISTS, composite tenant_id indexes, optimistic version column, and UNIQUE(tenant_id, idempotency_key)

CREATE TABLE IF NOT EXISTS advance_grok_regional_shard_directory_f36 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  home_region TEXT NOT NULL,
  active_regions_json TEXT NOT NULL,
  edge_ttfb_ms REAL NOT NULL,
  replication_signature_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f36_tenant_created
  ON advance_grok_regional_shard_directory_f36 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f36_tenant_region
  ON advance_grok_regional_shard_directory_f36 (tenant_id, home_region);

CREATE TABLE IF NOT EXISTS advance_grok_ecosystem_federation_links_f37 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  partner_org_id TEXT NOT NULL,
  negotiated_capabilities_json TEXT NOT NULL,
  negotiation_latency_ms REAL NOT NULL,
  handshake_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f37_tenant_created
  ON advance_grok_ecosystem_federation_links_f37 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f37_tenant_partner
  ON advance_grok_ecosystem_federation_links_f37 (tenant_id, partner_org_id);

CREATE TABLE IF NOT EXISTS advance_grok_web_workspace_sessions_f38 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  user_id TEXT NOT NULL,
  billing_tier TEXT NOT NULL,
  active_route TEXT NOT NULL,
  lcp_ms REAL NOT NULL,
  session_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f38_tenant_created
  ON advance_grok_web_workspace_sessions_f38 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f38_tenant_user
  ON advance_grok_web_workspace_sessions_f38 (tenant_id, user_id);

CREATE TABLE IF NOT EXISTS advance_grok_desktop_companion_profiles_f39 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  platform_os TEXT NOT NULL,
  device_id TEXT NOT NULL,
  air_gapped_mode INTEGER NOT NULL DEFAULT 0,
  vault_ciphertext_b64 TEXT NOT NULL,
  updater_signature_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f39_tenant_created
  ON advance_grok_desktop_companion_profiles_f39 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f39_tenant_device
  ON advance_grok_desktop_companion_profiles_f39 (tenant_id, device_id);

CREATE TABLE IF NOT EXISTS advance_grok_platform_integration_bindings_f40 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  target_platform TEXT NOT NULL,
  wave_id TEXT NOT NULL,
  standalone_verified INTEGER NOT NULL DEFAULT 1,
  binding_attestation_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f40_tenant_created
  ON advance_grok_platform_integration_bindings_f40 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f40_tenant_platform
  ON advance_grok_platform_integration_bindings_f40 (tenant_id, target_platform);
