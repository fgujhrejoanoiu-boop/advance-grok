-- Batch 7 Production Migration: R15-F31 .. R15-F35 (Issue #6)
-- Real SQLite tables with IF NOT EXISTS, composite tenant_id indexes, optimistic locking (version),
-- idempotency deduplication (UNIQUE(tenant_id, idempotency_key)), and SHA-256 audit chains.

-- R15-F31: Air-Gapped Sovereign Docker/Helm Bundle
CREATE TABLE IF NOT EXISTS advance_grok_deployment_release_meta_f31 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  release_tag TEXT NOT NULL,
  cluster_profile TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  attestation_hmac TEXT NOT NULL,
  boot_estimate_sec REAL NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f31_tenant_created ON advance_grok_deployment_release_meta_f31 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f31_tenant_release ON advance_grok_deployment_release_meta_f31 (tenant_id, release_tag);

-- R15-F32: Sandboxed Plugin & Marketplace Hook Runtime
CREATE TABLE IF NOT EXISTS advance_grok_installed_extensions_f32 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  plugin_version TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  cold_start_ms REAL NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f32_tenant_created ON advance_grok_installed_extensions_f32 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f32_tenant_plugin ON advance_grok_installed_extensions_f32 (tenant_id, plugin_id);

-- R15-F33: Full i18n, RTL & Regional Compliance Pack
CREATE TABLE IF NOT EXISTS advance_grok_i18n_override_bundles_f33 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  locale TEXT NOT NULL,
  direction TEXT NOT NULL,
  compliance_regime TEXT NOT NULL,
  gzip_bytes INTEGER NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f33_tenant_created ON advance_grok_i18n_override_bundles_f33 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f33_tenant_locale ON advance_grok_i18n_override_bundles_f33 (tenant_id, locale);

-- R15-F34: Offline-First Responsive PWA & Push Alerts
CREATE TABLE IF NOT EXISTS advance_grok_mobile_sync_cursors_f34 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  device_id TEXT NOT NULL,
  sync_cursor INTEGER NOT NULL DEFAULT 0,
  lighthouse_pwa_score INTEGER NOT NULL DEFAULT 95,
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
CREATE INDEX IF NOT EXISTS idx_f34_tenant_created ON advance_grok_mobile_sync_cursors_f34 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f34_tenant_device ON advance_grok_mobile_sync_cursors_f34 (tenant_id, device_id);

-- R15-F35: Self-Optimizing Autonomous Domain Agent v2
CREATE TABLE IF NOT EXISTS advance_grok_autonomous_agent_runs_f35 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  domain TEXT NOT NULL,
  step_count INTEGER NOT NULL DEFAULT 0,
  reward_score REAL NOT NULL DEFAULT 0,
  spinup_ms REAL NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f35_tenant_created ON advance_grok_autonomous_agent_runs_f35 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f35_tenant_domain ON advance_grok_autonomous_agent_runs_f35 (tenant_id, domain);
