import { useCallback, useEffect, useState } from "react";

export type Batch3FeatureKey = "R15-F11" | "R15-F12" | "R15-F13" | "R15-F14" | "R15-F15";

export interface Batch3FeatureConfig {
  id: Batch3FeatureKey;
  title: string;
  endpoint: string;
  alias: string;
  defaultPayload: () => Record<string, unknown>;
  nextStatus: string;
}

export interface Batch3RecordItem {
  id: string;
  status: string;
  version: number;
  auditChecksum?: string;
  degradedFallbackUsed?: boolean;
  updatedAt?: string;
}

export interface Batch3HealthInfo {
  featureId: string;
  circuitState: string;
  degraded: boolean;
  usageUnits: number;
}

export const BATCH3_FEATURES: readonly Batch3FeatureConfig[] = [
  {
    id: "R15-F11",
    title: "R07 Telemetry, Error & Usage Metering Hook",
    endpoint: "/api/v2/advance_grok/r07-telemetry-error-usage-metering-hook",
    alias: "/api/v2/r15-f11",
    nextStatus: "exported",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f11-${Date.now()}`,
      eventCategory: "trace",
      spanName: "workflow.execute",
      usageUnits: 2,
      spans: [
        { operation: "plan", durationMs: 14.2 },
        { operation: "actuate", durationMs: 41.8 },
      ],
    }),
  },
  {
    id: "R15-F12",
    title: "Typed MCP Server & Tool-Schema Contract",
    endpoint: "/api/v2/advance_grok/typed-mcp-server-tool-schema-contract",
    alias: "/api/v2/r15-f12",
    nextStatus: "published",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f12-${Date.now()}`,
      toolName: "browser_snapshot",
      contractVersion: "1.0.0",
      requiredScopes: ["r15:read", "mcp:invoke"],
      inputProperties: {
        url: { type: "string", required: true },
        fullPage: { type: "boolean", required: false },
      },
    }),
  },
  {
    id: "R15-F13",
    title: "R03 CloudEvents & Durable Workflow Bridge",
    endpoint: "/api/v2/advance_grok/r03-cloudevents-durable-workflow-bridge",
    alias: "/api/v2/r15-f13",
    nextStatus: "completed",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f13-${Date.now()}`,
      workflowId: "wf_onboarding_sync",
      eventType: "com.kestrel.workflow.started",
      steps: ["validate", "dispatch", "audit"],
      payload: { source: "control-plane" },
    }),
  },
  {
    id: "R15-F14",
    title: "R24 Hybrid Lexical-Vector Search Adapter",
    endpoint: "/api/v2/advance_grok/r24-hybrid-lexical-vector-search-adapter",
    alias: "/api/v2/r15-f14",
    nextStatus: "archived",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f14-${Date.now()}`,
      indexName: "runbooks_v1",
      queryText: "circuit breaker fallback latency",
      queryEmbedding: [0.8, 0.2, 0.5],
      documents: [
        { docId: "doc_1", text: "Circuit breaker fallback latency guide", embedding: [0.82, 0.18, 0.48] },
        { docId: "doc_2", text: "Billing invoice schedule", embedding: [0.1, 0.9, 0.05] },
      ],
      topK: 5,
      lexicalWeight: 0.5,
    }),
  },
  {
    id: "R15-F15",
    title: "Automated Contract, Load & Regression CI Suite",
    endpoint: "/api/v2/advance_grok/automated-contract-load-regression-ci-suite",
    alias: "/api/v2/r15-f15",
    nextStatus: "archived",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f15-${Date.now()}`,
      suiteName: "core-api-regression",
      targetRef: "refs/heads/main",
      contractChecks: [
        { name: "openapi-schema", passed: true },
        { name: "tenant-isolation", passed: true },
      ],
      latencySamplesMs: [24, 38, 45, 62, 81],
      slaP95BudgetMs: 180,
    }),
  },
];

export interface Batch3ControlPlaneProps {
  apiKey?: string;
  fetcher?: typeof fetch;
  onClose?: () => void;
}

export function Batch3ControlPlanePage({
  apiKey: initialApiKey = "",
  fetcher = fetch,
  onClose,
}: Batch3ControlPlaneProps) {
  const [selectedId, setSelectedId] = useState<Batch3FeatureKey>("R15-F11");
  const [apiKey, setApiKey] = useState(initialApiKey);
  const [items, setItems] = useState<Batch3RecordItem[]>([]);
  const [health, setHealth] = useState<Batch3HealthInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successNotice, setSuccessNotice] = useState<string | null>(null);

  const activeFeature =
    BATCH3_FEATURES.find((f) => f.id === selectedId) ?? BATCH3_FEATURES[0];

  const authHeaders = useCallback((): Record<string, string> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey.trim().length > 0) {
      headers.Authorization = `Bearer ${apiKey.trim()}`;
    }
    return headers;
  }, [apiKey]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const headers = authHeaders();
      const [listRes, healthRes] = await Promise.all([
        fetcher(activeFeature.endpoint, { method: "GET", headers, credentials: "include" }),
        fetcher(`${activeFeature.endpoint}/health`, { method: "GET", headers, credentials: "include" }),
      ]);
      if (!listRes.ok) {
        const errBody = (await listRes.json().catch(() => ({}))) as { error?: string };
        throw new Error(errBody.error ?? `Failed to load records (${listRes.status})`);
      }
      const listJson = (await listRes.json()) as { items?: Batch3RecordItem[] };
      setItems(Array.isArray(listJson.items) ? listJson.items : []);
      if (healthRes.ok) {
        setHealth((await healthRes.json()) as Batch3HealthInfo);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to reach platform control plane API.");
    } finally {
      setLoading(false);
    }
  }, [activeFeature.endpoint, authHeaders, fetcher]);

  useEffect(() => {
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

  const handleUpdate = async (item: Batch3RecordItem) => {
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

  return (
    <main
      aria-label="Platform Telemetry & Contract Control Plane"
      className="flex h-full min-w-0 flex-1 flex-col gap-4 overflow-y-auto bg-app p-6 text-ink"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline pb-4">
        <div>
          <h1 className="text-lg font-semibold">Platform Telemetry &amp; Contract Control Plane (R15-F11 – R15-F15)</h1>
          <p className="text-xs text-ink-secondary">
            Live SQLite-backed telemetry metering, MCP contracts, CloudEvents workflow bridges, hybrid search, and CI regression runs.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-xs text-ink-secondary" htmlFor="batch3-api-key">
            API Key
          </label>
          <input
            id="batch3-api-key"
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

      <nav aria-label="Batch 3 features" className="flex flex-wrap gap-2">
        {BATCH3_FEATURES.map((feat) => (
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
              Status: <strong>{health.degraded ? "DEGRADED FALLBACK" : "HEALTHY"}</strong> (circuit:{" "}
              {health.circuitState}, usage: {health.usageUnits})
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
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
    </main>
  );
}
