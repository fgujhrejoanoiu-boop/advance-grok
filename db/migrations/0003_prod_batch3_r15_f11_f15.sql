-- Migration 0003: Production Batch 3 (R15-F11 .. R15-F15)
-- Real SQLite schema with IF NOT EXISTS, composite tenant_id indexes,
-- idempotency uniqueness, optimistic locking version columns, and cascading deletes.

PRAGMA foreign_keys = ON;

-- R15-F11: R07 Telemetry, Error & Usage Metering Hook
CREATE TABLE IF NOT EXISTS advance_grok_telemetry_events_f11 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  event_category TEXT NOT NULL,
  span_name TEXT NOT NULL,
  error_code TEXT NOT NULL DEFAULT '',
  usage_units INTEGER NOT NULL DEFAULT 1,
  latency_ms REAL NOT NULL DEFAULT 0,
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

CREATE INDEX IF NOT EXISTS idx_f11_tenant_created
  ON advance_grok_telemetry_events_f11(tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS advance_grok_telemetry_spans_f11 (
  span_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  duration_ms REAL NOT NULL,
  error_fingerprint TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  FOREIGN KEY (event_id) REFERENCES advance_grok_telemetry_events_f11(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_f11_spans_tenant_event
  ON advance_grok_telemetry_spans_f11(tenant_id, event_id);

-- R15-F12: Typed MCP Server & Tool-Schema Contract
CREATE TABLE IF NOT EXISTS advance_grok_mcp_tool_contracts_f12 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  contract_version TEXT NOT NULL,
  schema_digest TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f12_tenant_tool
  ON advance_grok_mcp_tool_contracts_f12(tenant_id, tool_name, created_at DESC);

-- R15-F13: R03 CloudEvents & Durable Workflow Bridge
CREATE TABLE IF NOT EXISTS advance_grok_workflow_bridge_f13 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  step_state TEXT NOT NULL,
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

CREATE INDEX IF NOT EXISTS idx_f13_tenant_workflow
  ON advance_grok_workflow_bridge_f13(tenant_id, workflow_id, created_at DESC);

CREATE TABLE IF NOT EXISTS advance_grok_workflow_steps_f13 (
  step_id TEXT PRIMARY KEY,
  bridge_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  step_name TEXT NOT NULL,
  step_status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (bridge_id) REFERENCES advance_grok_workflow_bridge_f13(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_f13_steps_tenant_bridge
  ON advance_grok_workflow_steps_f13(tenant_id, bridge_id);

-- R15-F14: R24 Hybrid Lexical-Vector Search Adapter
CREATE TABLE IF NOT EXISTS advance_grok_hybrid_search_f14 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  index_name TEXT NOT NULL,
  query_hash TEXT NOT NULL,
  top_k INTEGER NOT NULL DEFAULT 10,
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

CREATE INDEX IF NOT EXISTS idx_f14_tenant_index
  ON advance_grok_hybrid_search_f14(tenant_id, index_name, created_at DESC);

-- R15-F15: Automated Contract, Load & Regression CI Suite
CREATE TABLE IF NOT EXISTS advance_grok_ci_regression_runs_f15 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  suite_name TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  pass_rate REAL NOT NULL DEFAULT 1.0,
  p95_ms REAL NOT NULL DEFAULT 0,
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

CREATE INDEX IF NOT EXISTS idx_f15_tenant_suite
  ON advance_grok_ci_regression_runs_f15(tenant_id, suite_name, created_at DESC);
