import { useCallback, useEffect, useState } from "react";

export type Batch1FeatureKey = "R15-F01" | "R15-F02" | "R15-F03" | "R15-F04" | "R15-F05";

export interface Batch1FeatureConfig {
  id: Batch1FeatureKey;
  title: string;
  endpoint: string;
  alias: string;
  defaultPayload: () => Record<string, unknown>;
  nextStatus: string;
}

export interface Batch1RecordItem {
  id: string;
  status: string;
  version: number;
  auditChecksum?: string;
  degradedFallbackUsed?: boolean;
  updatedAt?: string;
}

export interface Batch1HealthInfo {
  featureId: string;
  circuitState: string;
  degraded: boolean;
  usageUnits: number;
}

export const BATCH1_FEATURES: readonly Batch1FeatureConfig[] = [
  {
    id: "R15-F01",
    title: "Rust CDP/BiDi Multiplexer v2",
    endpoint: "/api/v2/advance_grok/rust-cdp-bidi-multiplexer-v2",
    alias: "/api/v2/r15-f01",
    nextStatus: "completed",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f01-${Date.now()}`,
      protocol: "hybrid",
      nodes: [
        { id: "n1", command: "navigate", targetUrl: "https://example.com" },
        { id: "n2", command: "wait_idle" },
      ],
      edges: [{ from: "n1", to: "n2" }],
    }),
  },
  {
    id: "R15-F02",
    title: "DOM + Vision Hybrid Grounding",
    endpoint: "/api/v2/advance_grok/dom-vision-hybrid-grounding",
    alias: "/api/v2/r15-f02",
    nextStatus: "verified",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f02-${Date.now()}`,
      pageUrl: "https://example.com/checkout",
      query: "Submit order button",
      domNodes: [
        {
          nodeId: "btn_submit",
          role: "button",
          label: "Submit order",
          bbox: { x: 100, y: 200, w: 120, h: 40 },
        },
      ],
      visionBoxes: [
        { boxId: "vb_1", confidence: 0.96, bbox: { x: 102, y: 201, w: 118, h: 38 } },
      ],
    }),
  },
  {
    id: "R15-F03",
    title: "Zero-Knowledge Bot Login & 2FA Vault",
    endpoint: "/api/v2/advance_grok/zero-knowledge-bot-login-2fa-vault",
    alias: "/api/v2/r15-f03",
    nextStatus: "rotated",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f03-${Date.now()}`,
      siteDomain: "portal.example.com",
      username: "automation-bot@example.com",
      secretPayload: "encrypted-at-rest-credential",
      lamportClock: 1,
    }),
  },
  {
    id: "R15-F04",
    title: "One-Click Live Human Takeover (HITL)",
    endpoint: "/api/v2/advance_grok/one-click-live-human-takeover-hitl",
    alias: "/api/v2/r15-f04",
    nextStatus: "human_active",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f04-${Date.now()}`,
      runId: `run_${Date.now()}`,
      reason: "payment_approval",
      rawConfidence: 0.62,
      sourceSpans: [
        { selector: "#pay-now", text: "Authorize payment", startOffset: 0, endOffset: 17 },
      ],
    }),
  },
  {
    id: "R15-F05",
    title: "Self-Healing Selector Recorder",
    endpoint: "/api/v2/advance_grok/self-healing-selector-recorder",
    alias: "/api/v2/r15-f05",
    nextStatus: "healed",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f05-${Date.now()}`,
      domain: "app.example.com",
      primarySelector: "button[data-testid='checkout']",
      fallbackSelectors: ["button.checkout-cta", "form button[type='submit']"],
      rules: [
        { id: "r1", action: "allow", pattern: "button[data-testid=*]" },
        { id: "r2", action: "heal", pattern: "button.checkout-cta" },
      ],
      edges: [{ from: "r1", to: "r2" }],
    }),
  },
];

export interface Batch1ControlPlaneProps {
  apiKey?: string;
  fetcher?: typeof fetch;
  onClose?: () => void;
}

export function Batch1ControlPlanePage({
  apiKey: initialApiKey = "",
  fetcher = fetch,
  onClose,
}: Batch1ControlPlaneProps) {
  const [selectedId, setSelectedId] = useState<Batch1FeatureKey>("R15-F01");
  const [apiKey, setApiKey] = useState(initialApiKey);
  const [items, setItems] = useState<Batch1RecordItem[]>([]);
  const [health, setHealth] = useState<Batch1HealthInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successNotice, setSuccessNotice] = useState<string | null>(null);

  const activeFeature =
    BATCH1_FEATURES.find((f) => f.id === selectedId) ?? BATCH1_FEATURES[0];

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
      const listJson = (await listRes.json()) as { items?: Batch1RecordItem[] };
      setItems(Array.isArray(listJson.items) ? listJson.items : []);
      if (healthRes.ok) {
        setHealth((await healthRes.json()) as Batch1HealthInfo);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to reach control plane API.");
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

  const handleUpdate = async (item: Batch1RecordItem) => {
    setLoading(true);
    setError(null);
    setSuccessNotice(null);
    try {
      const patchBody: Record<string, unknown> =
        activeFeature.id === "R15-F04"
          ? { expectedVersion: item.version, handoffStatus: activeFeature.nextStatus }
          : activeFeature.id === "R15-F03"
            ? { expectedVersion: item.version, lamportClock: item.version + 1, status: activeFeature.nextStatus }
            : { expectedVersion: item.version, status: activeFeature.nextStatus };
      const res = await fetcher(`${activeFeature.endpoint}/${item.id}`, {
        method: "PATCH",
        headers: authHeaders(),
        credentials: "include",
        body: JSON.stringify(patchBody),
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
      aria-label="Core Automation Control Plane"
      className="flex h-full min-w-0 flex-1 flex-col gap-4 overflow-y-auto bg-app p-6 text-ink"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline pb-4">
        <div>
          <h1 className="text-lg font-semibold">Core Automation Control Plane (R15-F01 – R15-F05)</h1>
          <p className="text-xs text-ink-secondary">
            Live SQLite-backed CRUD, fail-closed API-key/session auth, and optimistic locking.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-xs text-ink-secondary" htmlFor="batch1-api-key">
            API Key
          </label>
          <input
            id="batch1-api-key"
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

      <nav aria-label="Batch 1 features" className="flex flex-wrap gap-2">
        {BATCH1_FEATURES.map((feat) => (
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
