-- Advance Grok Production Migration 0015: Batch 15 (R15-F71 to R15-F75, Issue #7)
-- Real SQLite schema with IF NOT EXISTS, composite tenant_id indexes, optimistic version column, and UNIQUE(tenant_id, idempotency_key)

CREATE TABLE IF NOT EXISTS advance_grok_desktop_companion_f71 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  device_id TEXT NOT NULL,
  intranet_target_url TEXT NOT NULL,
  relay_ciphertext_b64 TEXT NOT NULL,
  focus_lock_enabled INTEGER NOT NULL DEFAULT 1,
  companion_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f71_tenant_created
  ON advance_grok_desktop_companion_f71 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f71_tenant_device
  ON advance_grok_desktop_companion_f71 (tenant_id, device_id);

CREATE TABLE IF NOT EXISTS advance_grok_ipi_sanitizer_f72 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  source_url TEXT NOT NULL,
  canary_token_hash TEXT NOT NULL,
  injections_blocked INTEGER NOT NULL DEFAULT 0,
  exfil_urls_blocked INTEGER NOT NULL DEFAULT 0,
  data_fence_applied INTEGER NOT NULL DEFAULT 1,
  sanitizer_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f72_tenant_created
  ON advance_grok_ipi_sanitizer_f72 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f72_tenant_url
  ON advance_grok_ipi_sanitizer_f72 (tenant_id, source_url);

CREATE TABLE IF NOT EXISTS advance_grok_fair_share_pool_f73 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  workload_class TEXT NOT NULL,
  pool_quota_slots INTEGER NOT NULL,
  boot_latency_ms REAL NOT NULL,
  preempted_checkpoint_id TEXT,
  scheduler_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f73_tenant_created
  ON advance_grok_fair_share_pool_f73 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f73_tenant_class
  ON advance_grok_fair_share_pool_f73 (tenant_id, workload_class);

CREATE TABLE IF NOT EXISTS advance_grok_captcha_human_queue_f74 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  session_id TEXT NOT NULL,
  challenge_type TEXT NOT NULL,
  webrtc_room_id TEXT NOT NULL,
  handback_seconds REAL NOT NULL DEFAULT 0,
  sla_alert_triggered INTEGER NOT NULL DEFAULT 0,
  queue_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f74_tenant_created
  ON advance_grok_captcha_human_queue_f74 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f74_tenant_session
  ON advance_grok_captcha_human_queue_f74 (tenant_id, session_id);

CREATE TABLE IF NOT EXISTS advance_grok_viewport_tiler_f75 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  viewport_label TEXT NOT NULL,
  original_tokens INTEGER NOT NULL,
  compressed_tokens INTEGER NOT NULL,
  token_savings_pct REAL NOT NULL,
  pii_masked_count INTEGER NOT NULL DEFAULT 0,
  zoom_pass_triggered INTEGER NOT NULL DEFAULT 0,
  tiler_receipt_hmac TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f75_tenant_created
  ON advance_grok_viewport_tiler_f75 (tenant_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_f75_tenant_viewport
  ON advance_grok_viewport_tiler_f75 (tenant_id, viewport_label);
