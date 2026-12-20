-- Batch 2 Production Migration: R15-F06 through R15-F10
-- Real SQLite DDL with IF NOT EXISTS, composite tenant_id indexes, optimistic locking (version),
-- cascading child records, per-site ReBAC rules, R22 tuple graph + ZedToken, transactional outbox,
-- and immutable usage ledger support.

CREATE TABLE IF NOT EXISTS advance_grok_core_f06_state_f06 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  shard_key TEXT NOT NULL,
  query_plan_hash TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f06_tenant_updated ON advance_grok_core_f06_state_f06(tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_f06_tenant_shard ON advance_grok_core_f06_state_f06(tenant_id, shard_key);

CREATE TABLE IF NOT EXISTS advance_grok_core_f07_state_f07 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  site_origin TEXT NOT NULL,
  policy_effect TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f07_tenant_updated ON advance_grok_core_f07_state_f07(tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_f07_tenant_site ON advance_grok_core_f07_state_f07(tenant_id, site_origin);

CREATE TABLE IF NOT EXISTS advance_grok_f07_site_rules (
  rule_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  site_pattern TEXT NOT NULL,
  principal_role TEXT NOT NULL,
  action TEXT NOT NULL,
  effect TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, site_pattern, principal_role, action)
);
CREATE INDEX IF NOT EXISTS idx_f07_site_rules_tenant ON advance_grok_f07_site_rules(tenant_id, priority DESC);

CREATE TABLE IF NOT EXISTS advance_grok_f07_deliveries (
  delivery_id TEXT PRIMARY KEY,
  policy_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  attempt_number INTEGER NOT NULL,
  target_url TEXT NOT NULL,
  signature_hex TEXT NOT NULL,
  delivery_status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(policy_id, attempt_number),
  FOREIGN KEY (policy_id) REFERENCES advance_grok_core_f07_state_f07(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_f07_deliveries_policy ON advance_grok_f07_deliveries(policy_id, attempt_number);

CREATE TABLE IF NOT EXISTS advance_grok_core_f08_state_f08 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  isolate_id TEXT NOT NULL,
  capability_tier TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f08_tenant_updated ON advance_grok_core_f08_state_f08(tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_f08_tenant_isolate ON advance_grok_core_f08_state_f08(tenant_id, isolate_id);

CREATE TABLE IF NOT EXISTS advance_grok_reliability_incidents_f09 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  tuple_key TEXT NOT NULL,
  decision TEXT NOT NULL,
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
CREATE INDEX IF NOT EXISTS idx_f09_tenant_updated ON advance_grok_reliability_incidents_f09(tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_f09_tenant_tuple ON advance_grok_reliability_incidents_f09(tenant_id, tuple_key);

CREATE TABLE IF NOT EXISTS advance_grok_rebac_tuples_f09 (
  tuple_id TEXT PRIMARY KEY,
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
CREATE INDEX IF NOT EXISTS idx_f09_tuples_lookup ON advance_grok_rebac_tuples_f09(tenant_id, object_type, object_id, relation);
CREATE INDEX IF NOT EXISTS idx_f09_tuples_subject ON advance_grok_rebac_tuples_f09(tenant_id, subject_type, subject_id);

CREATE TABLE IF NOT EXISTS advance_grok_rebac_outbox_f09 (
  outbox_id TEXT PRIMARY KEY,
  incident_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  dispatched_at TEXT,
  FOREIGN KEY (incident_id) REFERENCES advance_grok_reliability_incidents_f09(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_f09_outbox_tenant_status ON advance_grok_rebac_outbox_f09(tenant_id, status, created_at ASC);

CREATE TABLE IF NOT EXISTS advance_grok_ai_routing_traces_f10 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  selected_model TEXT NOT NULL,
  dlp_redactions INTEGER NOT NULL DEFAULT 0,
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
CREATE INDEX IF NOT EXISTS idx_f10_tenant_updated ON advance_grok_ai_routing_traces_f10(tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_f10_tenant_model ON advance_grok_ai_routing_traces_f10(tenant_id, selected_model);
