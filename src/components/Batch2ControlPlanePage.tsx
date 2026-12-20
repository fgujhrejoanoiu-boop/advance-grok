import { useCallback, useEffect, useState } from "react";

export type Batch2FeatureKey = "R15-F06" | "R15-F07" | "R15-F08" | "R15-F09" | "R15-F10";

export interface Batch2SpecialAction {
  label: string;
  method: "POST" | "GET";
  subpath: string;
  body?: () => Record<string, unknown>;
}

export interface Batch2FeatureConfig {
  id: Batch2FeatureKey;
  title: string;
  endpoint: string;
  alias: string;
  supportsStream: boolean;
  defaultPayload: () => Record<string, unknown>;
  nextStatus: string;
  specialAction?: Batch2SpecialAction;
}

export interface Batch2RecordItem {
  id: string;
  status: string;
  version: number;
  auditChecksum?: string;
  degradedFallbackUsed?: boolean;
  updatedAt?: string;
}

export interface Batch2HealthInfo {
  featureId: string;
  circuitState: string;
  degraded?: boolean;
  status?: string;
  usageUnits?: number;
  usageTotal?: number;
  tenantUsageUnits?: number;
}

export interface Batch2AuditVerification {
  valid: boolean;
  checkedCount: number;
  brokenRecordId: string | null;
}

export const BATCH2_FEATURES: readonly Batch2FeatureConfig[] = [
  {
    id: "R15-F06",
    title: "Cloudflare Durable Objects Fleet Plane",
    endpoint: "/api/v2/advance_grok/cloudflare-durable-objects-fleet-plane",
    alias: "/api/v2/r15-f06",
    supportsStream: true,
    nextStatus: "completed",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f06-${Date.now()}`,
      shardKey: "fleet-shard-us-east-1",
      queryText: "active browser sessions error rate",
      filters: [{ field: "region", op: "eq", value: "us-east-1" }],
      lexicalRanking: ["session_1", "session_2"],
      vectorRanking: ["session_2", "session_3"],
      authorizedDocIds: ["session_1", "session_2"],
      estimatedCorpusSize: 10_000_000,
      memoryBudgetMb: 256,
    }),
  },
  {
    id: "R15-F07",
    title: "Per-Site ReBAC Action Policy Engine",
    endpoint: "/api/v2/advance_grok/per-site-rebac-action-policy-engine",
    alias: "/api/v2/r15-f07",
    supportsStream: true,
    nextStatus: "enforced",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f07-${Date.now()}`,
      siteOrigin: "https://app.example.com",
      principalRole: "operator",
      action: "submit",
      webhookUrl: "https://hooks.example.com/rebac",
      maxRetries: 3,
    }),
    specialAction: {
      label: "Upsert Site Rule",
      method: "POST",
      subpath: "/rules",
      body: () => ({
        sitePattern: "https://*.example.com",
        principalRole: "operator",
        action: "submit",
        effect: "require_hitl",
        priority: 200,
      }),
    },
  },
  {
    id: "R15-F08",
    title: "Headless /v1/actuate REST/MCP API",
    endpoint: "/api/v2/advance_grok/headless-v1-actuate-rest-mcp-api",
    alias: "/api/v2/r15-f08",
    supportsStream: true,
    nextStatus: "completed",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f08-${Date.now()}`,
      capabilityTier: "standard",
      command: "navigate",
      targetUrl: "https://example.com/dashboard",
      cpuLimitMs: 1000,
      memoryLimitMb: 256,
      abiVersion: "abi.v2",
    }),
    specialAction: {
      label: "MCP tools/list",
      method: "POST",
      subpath: "/mcp",
      body: () => ({
        jsonrpc: "2.0",
        id: `mcp-${Date.now()}`,
        method: "tools/list",
      }),
    },
  },
  {
    id: "R15-F09",
    title: "R22 Authzed ReBAC & Tenant Isolation",
    endpoint: "/api/v2/advance_grok/r22-authzed-rebac-tenant-isolation",
    alias: "/api/v2/r15-f09",
    supportsStream: false,
    nextStatus: "revoked",
    defaultPayload: () => ({
      schemaVersion: "contracts.auth.rebac.grpc.v1",
      idempotencyKey: `ui-f09-${Date.now()}`,
      objectType: "workspace",
      objectId: "default",
      relation: "editor",
      subjectType: "user",
      subjectId: "operator_1",
    }),
    specialAction: {
      label: "Replay Outbox",
      method: "POST",
      subpath: "/outbox/replay",
      body: () => ({}),
    },
  },
  {
    id: "R15-F10",
    title: "R38 Unified AI Router & DLP Guardrails",
    endpoint: "/api/v2/advance_grok/r38-unified-ai-router-dlp-guardrails",
    alias: "/api/v2/r15-f10",
    supportsStream: false,
    nextStatus: "archived",
    defaultPayload: () => ({
      schemaVersion: "contracts.ai.router.openai.v1",
      idempotencyKey: `ui-f10-${Date.now()}`,
      prompt: "Summarize quarterly SLA metrics cleanly.",
      priority: "balanced",
      maxLatencyMs: 1500,
      maxCostUsd: 0.05,
      dlpRedact: true,
    }),
    specialAction: {
      label: "OpenAI Chat Test",
      method: "POST",
      subpath: "/v1/chat/completions",
      body: () => ({
        model: "auto",
        messages: [{ role: "user", content: "Summarize SLA latency for ops@example.com" }],
        priority: "balanced",
        dlp_redact: true,
      }),
    },
  },
];

export interface Batch2ControlPlaneProps {
  apiKey?: string;
  fetcher?: typeof fetch;
  onClose?: () => void;
}

export function Batch2ControlPlanePage({
  apiKey: initialApiKey = "",
  fetcher = fetch,
  onClose,
}: Batch2ControlPlaneProps) {
  const [selectedId, setSelectedId] = useState<Batch2FeatureKey>("R15-F06");
  const [apiKey, setApiKey] = useState(initialApiKey);
  const [items, setItems] = useState<Batch2RecordItem[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [health, setHealth] = useState<Batch2HealthInfo | null>(null);
  const [auditResult, setAuditResult] = useState<Batch2AuditVerification | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successNotice, setSuccessNotice] = useState<string | null>(null);

  const activeFeature =
    BATCH2_FEATURES.find((f) => f.id === selectedId) ?? BATCH2_FEATURES[0];

  const authHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey.trim().length > 0) {
      headers.Authorization = `Bearer ${apiKey.trim()}`;
    }
    return headers;
  }, [apiKey]);

  const loadData = useCallback(
    async (cursor?: string | null) => {
      setLoading(true);
      setError(null);
      try {
        const headers = authHeaders();
        const listUrl = cursor
          ? `${activeFeature.endpoint}?cursor=${encodeURIComponent(cursor)}`
          : activeFeature.endpoint;
        const [listRes, healthRes] = await Promise.all([
          fetcher(listUrl, { method: "GET", headers, credentials: "include" }),
          fetcher(`${activeFeature.endpoint}/healthz`, {
            method: "GET",
            headers,
            credentials: "include",
          }),
        ]);
        if (!listRes.ok) {
          const errBody = (await listRes.json().catch(() => ({}))) as { error?: string };
          throw new Error(errBody.error ?? `Failed to load records (${listRes.status})`);
        }
        const listJson = (await listRes.json()) as {
          items?: Batch2RecordItem[];
          nextCursor?: string | null;
        };
        setItems(Array.isArray(listJson.items) ? listJson.items : []);
        setNextCursor(listJson.nextCursor ?? null);
        if (healthRes.ok) {
          setHealth((await healthRes.json()) as Batch2HealthInfo);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Unable to reach fleet control plane API.");
      } finally {
        setLoading(false);
      }
    },
    [activeFeature.endpoint, authHeaders, fetcher],
  );

  useEffect(() => {
    setAuditResult(null);
    setNextCursor(null);
    void loadData();
  }, [loadData]);

  const handleCreate = async () => {
    setLoading(true);
    setError(null);
    setSuccessNotice(null);
    try {
      const res = await fetcher(activeFeature.endpoint, {
        method: "POST",
        headers: authHeaders(),
        credentials: "include",
        body: JSON.stringify(activeFeature.defaultPayload()),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error ?? `Create failed (${res.status})`);
      }
      setSuccessNotice(`Created new ${activeFeature.id} record.`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Create operation failed.");
      setLoading(false);
    }
  };

  const handleVerifyAudit = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetcher(`${activeFeature.endpoint}/audit/verify`, {
        method: "GET",
        headers: authHeaders(),
        credentials: "include",
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error ?? `Audit verify failed (${res.status})`);
      }
      const data = (await res.json()) as Batch2AuditVerification;
      setAuditResult(data);
      setSuccessNotice(
        data.valid
          ? `Audit chain verified (${data.checkedCount} records intact).`
          : `Tampering detected at record ${data.brokenRecordId ?? "unknown"}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Audit verification failed.");
    } finally {
      setLoading(false);
    }
  };

  const handleSpecialAction = async () => {
    const action = activeFeature.specialAction;
    if (!action) return;
    setLoading(true);
    setError(null);
    setSuccessNotice(null);
    try {
      const res = await fetcher(`${activeFeature.endpoint}${action.subpath}`, {
        method: action.method,
        headers: authHeaders(),
        credentials: "include",
        ...(action.body ? { body: JSON.stringify(action.body()) } : {}),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error ?? `${action.label} failed (${res.status})`);
      }
      setSuccessNotice(`${activeFeature.id}: ${action.label} succeeded.`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : `${action.label} failed.`);
      setLoading(false);
    }
  };

  const handleStream = async (id: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetcher(`${activeFeature.endpoint}/${id}/stream`, {
        method: "GET",
        headers: authHeaders(),
        credentials: "include",
      });
      if (!res.ok) {
        throw new Error(`SSE stream failed (${res.status})`);
      }
      const text = await res.text();
      const eventCount = text.split("\n\n").filter((chunk) => chunk.trim().length > 0).length;
      setSuccessNotice(`Streamed ${eventCount} SSE progress events for ${id}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "SSE progress stream failed.");
    } finally {
      setLoading(false);
    }
  };

  const handleUpdate = async (item: Batch2RecordItem) => {
    setLoading(true);
    setError(null);
    setSuccessNotice(null);
    try {
      const res = await fetcher(`${activeFeature.endpoint}/${item.id}`, {
        method: "PATCH",
        headers: authHeaders(),
        credentials: "include",
        body: JSON.stringify({ expectedVersion: item.version, status: activeFeature.nextStatus }),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error ?? `Update failed (${res.status})`);
      }
      setSuccessNotice(`Updated ${item.id} to ${activeFeature.nextStatus}.`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Update operation failed.");
      setLoading(false);
    }
  };

  const handleDelete = async (id: string) => {
    setLoading(true);
    setError(null);
    setSuccessNotice(null);
    try {
      const res = await fetcher(`${activeFeature.endpoint}/${id}`, {
        method: "DELETE",
        headers: authHeaders(),
        credentials: "include",
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error ?? `Delete failed (${res.status})`);
      }
      setSuccessNotice(`Deleted ${id} (usage ledger preserved).`);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete operation failed.");
      setLoading(false);
    }
  };

  const usageDisplay =
    health?.usageUnits ?? health?.usageTotal ?? health?.tenantUsageUnits ?? 0;
  const isDegraded = health?.degraded === true || health?.status === "degraded";

  return (
    <main
      aria-label="Fleet & Security Control Plane"
      className="flex h-full min-w-0 flex-1 flex-col gap-4 overflow-y-auto bg-app p-6 text-ink"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline pb-4">
        <div>
          <h1 className="text-lg font-semibold">
            Fleet &amp; Security Control Plane (R15-F06 – R15-F10)
          </h1>
          <p className="text-xs text-ink-secondary">
            Live SQLite-backed fleet queries, per-site ReBAC rules, /v1/actuate MCP runtime, R22 ZedToken isolation, and OpenAI-compatible AI DLP routing.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-xs text-ink-secondary" htmlFor="batch2-api-key">
            API Key
          </label>
          <input
            id="batch2-api-key"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="Bearer agk_..."
            className="rounded border border-hairline bg-card px-2 py-1 text-xs"
          />
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded border border-hairline px-2.5 py-1 text-xs hover:bg-raised"
            >
              Close
            </button>
          )}
        </div>
      </header>

      <nav aria-label="Batch 2 features" className="flex flex-wrap gap-2">
        {BATCH2_FEATURES.map((feat) => (
          <button
            key={feat.id}
            type="button"
            aria-pressed={feat.id === selectedId}
            onClick={() => setSelectedId(feat.id)}
            className={`rounded-md border px-3 py-1.5 text-xs font-medium ${
              feat.id === selectedId
                ? "border-ink bg-raised text-ink"
                : "border-hairline bg-card text-ink-secondary hover:text-ink"
            }`}
          >
            {feat.id}: {feat.title}
          </button>
        ))}
      </nav>

      <section
        aria-label="Service health and actions"
        className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-hairline bg-card p-3 text-xs"
      >
        <div className="flex flex-wrap items-center gap-4">
          <span>
            Endpoint: <code>{activeFeature.endpoint}</code>
          </span>
          <span>
            Alias: <code>{activeFeature.alias}</code>
          </span>
          {health && (
            <span data-testid="health-badge">
              Status: <strong>{isDegraded ? "DEGRADED FALLBACK" : "HEALTHY"}</strong> (circuit:{" "}
              {health.circuitState}, usage: {usageDisplay})
            </span>
          )}
          {auditResult && (
            <span data-testid="audit-badge">
              Audit: <strong>{auditResult.valid ? "INTACT" : "TAMPERED"}</strong> (
              {auditResult.checkedCount})
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            className="rounded border border-hairline px-3 py-1 hover:bg-raised disabled:opacity-50"
          >
            Refresh
          </button>
          <button
            type="button"
            onClick={() => void handleVerifyAudit()}
            disabled={loading}
            className="rounded border border-hairline px-3 py-1 hover:bg-raised disabled:opacity-50"
          >
            Verify Audit Chain
          </button>
          {activeFeature.specialAction && (
            <button
              type="button"
              onClick={() => void handleSpecialAction()}
              disabled={loading}
              className="rounded border border-hairline px-3 py-1 hover:bg-raised disabled:opacity-50"
            >
              {activeFeature.specialAction.label}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCreate()}
            disabled={loading}
            className="rounded bg-ink px-3 py-1 text-app disabled:opacity-50"
          >
            Create {activeFeature.id} Record
          </button>
        </div>
      </section>

      {error && (
        <div role="alert" className="rounded border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-600">
          {error}
        </div>
      )}
      {successNotice && (
        <div role="status" className="rounded border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-700">
          {successNotice}
        </div>
      )}

      {loading && items.length === 0 ? (
        <div className="py-8 text-center text-xs text-ink-secondary">Loading records…</div>
      ) : items.length === 0 ? (
        <div className="rounded border border-dashed border-hairline py-8 text-center text-xs text-ink-secondary">
          No {activeFeature.id} records yet. Click &ldquo;Create {activeFeature.id} Record&rdquo; to persist one.
        </div>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded border border-hairline bg-card px-3 py-2 text-xs"
            >
              <div className="flex flex-col gap-0.5">
                <span className="font-mono font-medium">{item.id}</span>
                <span className="text-ink-secondary">
                  status: <strong>{item.status}</strong> · v{item.version}
                  {item.degradedFallbackUsed ? " · degraded" : ""}
                </span>
              </div>
              <div className="flex items-center gap-2">
                {activeFeature.supportsStream && (
                  <button
                    type="button"
                    onClick={() => void handleStream(item.id)}
                    disabled={loading}
                    className="rounded border border-hairline px-2 py-1 hover:bg-raised disabled:opacity-50"
                  >
                    Stream SSE
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleUpdate(item)}
                  disabled={loading}
                  className="rounded border border-hairline px-2 py-1 hover:bg-raised disabled:opacity-50"
                >
                  Advance ({activeFeature.nextStatus})
                </button>
                <button
                  type="button"
                  onClick={() => void handleDelete(item.id)}
                  disabled={loading}
                  className="rounded border border-red-500/40 px-2 py-1 text-red-600 hover:bg-red-500/10 disabled:opacity-50"
                >
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {nextCursor && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => void loadData(nextCursor)}
            disabled={loading}
            className="rounded border border-hairline px-3 py-1 text-xs hover:bg-raised disabled:opacity-50"
          >
            Next Page
          </button>
        </div>
      )}
    </main>
  );
}
