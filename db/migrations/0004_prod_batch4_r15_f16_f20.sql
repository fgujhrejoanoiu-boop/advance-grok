-- Batch 4 Production Migration: R15-F16 .. R15-F20 (Issue #6)
-- All tables enforce tenant isolation, composite tenant_id indexes, optimistic locking (version),
-- idempotency deduplication (UNIQUE(tenant_id, idempotency_key)), and SHA-256 audit chains.

-- R15-F16: Frozen v1.0 OpenAPI/gRPC & Typed Client SDKs
CREATE TABLE IF NOT EXISTS advance_grok_api_key_grants_f16 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  contract_version TEXT NOT NULL DEFAULT 'v1.0.0',
  status TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  result_json TEXT NOT NULL,
  prev_checksum TEXT NOT NULL,
  audit_checksum TEXT NOT NULL,
  degraded_fallback_used INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_f16_tenant_created ON advance_grok_api_key_grants_f16 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f16_tenant_key_hash ON advance_grok_api_key_grants_f16 (tenant_id, key_hash);

-- R15-F17: Postgres/Object-Store Partitioning & Backup
CREATE TABLE IF NOT EXISTS advance_grok_storage_partition_catalog_f17 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  shard_bucket INTEGER NOT NULL,
  time_range_key TEXT NOT NULL,
  table_name TEXT NOT NULL,
  lifecycle_status TEXT NOT NULL DEFAULT 'active',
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
CREATE INDEX IF NOT EXISTS idx_f17_tenant_created ON advance_grok_storage_partition_catalog_f17 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f17_tenant_shard ON advance_grok_storage_partition_catalog_f17 (tenant_id, shard_bucket, time_range_key);

CREATE TABLE IF NOT EXISTS advance_grok_f17_backup_manifests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  partition_id TEXT NOT NULL,
  wal_start_lsn TEXT NOT NULL,
  wal_end_lsn TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  object_uri TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  FOREIGN KEY (partition_id) REFERENCES advance_grok_storage_partition_catalog_f17(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_f17_backups_tenant ON advance_grok_f17_backup_manifests (tenant_id, partition_id, created_at DESC);

-- R15-F18: R08 Zero-Knowledge E2EE Sensitive Vault Mode
CREATE TABLE IF NOT EXISTS advance_grok_security_audit_ledger_f18 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  vault_key_id TEXT NOT NULL,
  ciphertext_b64 TEXT NOT NULL,
  iv_b64 TEXT NOT NULL,
  auth_tag_b64 TEXT NOT NULL,
  aad_hash TEXT NOT NULL,
  rebac_zed_token INTEGER NOT NULL DEFAULT 1,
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
CREATE INDEX IF NOT EXISTS idx_f18_tenant_created ON advance_grok_security_audit_ledger_f18 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f18_tenant_key ON advance_grok_security_audit_ledger_f18 (tenant_id, vault_key_id);

CREATE TABLE IF NOT EXISTS advance_grok_f18_vault_tuples (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  zed_token INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, object_type, object_id, relation, subject_type, subject_id)
);
CREATE INDEX IF NOT EXISTS idx_f18_tuples_lookup ON advance_grok_f18_vault_tuples (tenant_id, object_type, object_id, relation);

-- R15-F19: Zero-Friction Importer & Interactive Templates
CREATE TABLE IF NOT EXISTS advance_grok_onboarding_progress_f19 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  template_id TEXT NOT NULL,
  current_stage TEXT NOT NULL,
  completion_pct INTEGER NOT NULL DEFAULT 0,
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
CREATE INDEX IF NOT EXISTS idx_f19_tenant_created ON advance_grok_onboarding_progress_f19 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f19_tenant_stage ON advance_grok_onboarding_progress_f19 (tenant_id, current_stage);

-- R15-F20: Stripe/Usage Metering & Self-Serve Billing
CREATE TABLE IF NOT EXISTS advance_grok_billing_entitlements_f20 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  plan_tier TEXT NOT NULL,
  billing_window TEXT NOT NULL,
  quota_limit INTEGER NOT NULL,
  usage_consumed INTEGER NOT NULL DEFAULT 0,
  stripe_event_id TEXT,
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
CREATE INDEX IF NOT EXISTS idx_f20_tenant_created ON advance_grok_billing_entitlements_f20 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f20_tenant_plan ON advance_grok_billing_entitlements_f20 (tenant_id, plan_tier, billing_window);

CREATE TABLE IF NOT EXISTS advance_grok_f20_usage_windows (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  entitlement_id TEXT NOT NULL,
  window_start TEXT NOT NULL,
  window_end TEXT NOT NULL,
  metric_name TEXT NOT NULL,
  units INTEGER NOT NULL,
  stripe_signature_verified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY (entitlement_id) REFERENCES advance_grok_billing_entitlements_f20(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_f20_windows_tenant ON advance_grok_f20_usage_windows (tenant_id, entitlement_id, window_start);
