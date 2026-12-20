-- Batch 6 Production Migration: R15-F26 .. R15-F30 (Issue #6)
-- Real SQLite tables with IF NOT EXISTS, composite tenant_id indexes, optimistic locking (version),
-- idempotency deduplication (UNIQUE(tenant_id, idempotency_key)), and SHA-256 audit chains.

-- R15-F26: R25 Branded Email Edge & Inbound Reply Pipe
CREATE TABLE IF NOT EXISTS advance_grok_comms_delivery_log_f26 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  direction TEXT NOT NULL,
  from_address TEXT NOT NULL,
  to_address TEXT NOT NULL,
  subject TEXT NOT NULL,
  dkim_selector TEXT NOT NULL,
  dkim_signature TEXT NOT NULL,
  mta_sts_mode TEXT NOT NULL,
  reply_token_hash TEXT NOT NULL,
  enqueue_ms REAL NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f26_tenant_created ON advance_grok_comms_delivery_log_f26 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f26_tenant_reply_token ON advance_grok_comms_delivery_log_f26 (tenant_id, reply_token_hash);

-- R15-F27: SSO (SAML/OIDC), SCIM & Immutable Audit Log
CREATE TABLE IF NOT EXISTS advance_grok_enterprise_scim_sync_f27 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  protocol TEXT NOT NULL,
  idp_issuer TEXT NOT NULL,
  external_group_id TEXT NOT NULL,
  target_resource TEXT NOT NULL,
  propagation_ms REAL NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f27_tenant_created ON advance_grok_enterprise_scim_sync_f27 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f27_tenant_group ON advance_grok_enterprise_scim_sync_f27 (tenant_id, external_group_id);

CREATE TABLE IF NOT EXISTS advance_grok_f27_rebac_tuples (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  sync_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  object_ref TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(tenant_id, subject_id, relation, object_ref),
  FOREIGN KEY (sync_id) REFERENCES advance_grok_enterprise_scim_sync_f27(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_f27_tuples_tenant_subject ON advance_grok_f27_rebac_tuples (tenant_id, subject_id, object_ref);

-- R15-F28: R42 LightRAG Multi-Hop Context Enrichment
CREATE TABLE IF NOT EXISTS advance_grok_graph_sync_entities_f28 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  namespace TEXT NOT NULL,
  entity_name TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  summary TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f28_tenant_created ON advance_grok_graph_sync_entities_f28 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f28_tenant_entity ON advance_grok_graph_sync_entities_f28 (tenant_id, namespace, entity_name);

CREATE TABLE IF NOT EXISTS advance_grok_f28_graph_edges (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  source_entity_id TEXT NOT NULL,
  target_entity_name TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  created_at TEXT NOT NULL,
  FOREIGN KEY (source_entity_id) REFERENCES advance_grok_graph_sync_entities_f28(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_f28_edges_tenant_src ON advance_grok_f28_graph_edges (tenant_id, source_entity_id);
CREATE INDEX IF NOT EXISTS idx_f28_edges_tenant_tgt ON advance_grok_f28_graph_edges (tenant_id, target_entity_name);

-- R15-F29: R02 Multilingual TTS & R10 Voice Command Mode
CREATE TABLE IF NOT EXISTS advance_grok_audio_media_sessions_f29 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  locale TEXT NOT NULL,
  codec TEXT NOT NULL,
  voice_profile TEXT NOT NULL,
  ttfa_ms REAL NOT NULL,
  chunk_count INTEGER NOT NULL,
  vad_speech_detected INTEGER NOT NULL DEFAULT 0,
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
CREATE INDEX IF NOT EXISTS idx_f29_tenant_created ON advance_grok_audio_media_sessions_f29 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f29_tenant_locale ON advance_grok_audio_media_sessions_f29 (tenant_id, locale);

-- R15-F30: R34 Neural OCR & R43 Attachment Ingestion
CREATE TABLE IF NOT EXISTS advance_grok_ocr_extraction_jobs_f30 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  engine_selected TEXT NOT NULL,
  confidence REAL NOT NULL,
  latency_per_page_ms REAL NOT NULL,
  page_count INTEGER NOT NULL DEFAULT 1,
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
CREATE INDEX IF NOT EXISTS idx_f30_tenant_created ON advance_grok_ocr_extraction_jobs_f30 (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_f30_tenant_engine ON advance_grok_ocr_extraction_jobs_f30 (tenant_id, engine_selected);
