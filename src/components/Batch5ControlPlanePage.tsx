import { useCallback, useEffect, useState } from "react";

export interface Batch5FeatureTab {
  id: "R15-F21" | "R15-F22" | "R15-F23" | "R15-F24" | "R15-F25";
  title: string;
  endpoint: string;
  alias: string;
  defaultPayload: () => Record<string, unknown>;
  extraAction?: { label: string; method: "GET" | "POST"; subPath: string; body?: Record<string, unknown> };
}

export const BATCH5_FEATURES: readonly Batch5FeatureTab[] = [
  {
    id: "R15-F21",
    title: "Edge Caching, Streaming & Latency Optimization",
    endpoint: "/api/v2/advance_grok/edge-caching-streaming-latency-optimization",
    alias: "/api/v2/r15-f21",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f21-${Date.now()}`,
      cacheNamespace: "edge.controlplane",
      maxEntries: 256,
      ttlMs: 30_000,
      sampleRequests: 40,
      baselineLatencyMs: 120,
    }),
    extraAction: {
      label: "Run Singleflight Probe",
      method: "POST",
      subPath: "/coalesce",
      body: { cacheNamespace: "edge.controlplane", cacheKey: "probe-key", concurrentCallers: 8 },
    },
  },
  {
    id: "R15-F22",
    title: "R11 CRDT Multiplayer Co-Editing & Presence",
    endpoint: "/api/v2/advance_grok/r11-crdt-multiplayer-co-editing-presence",
    alias: "/api/v2/r15-f22",
    defaultPayload: () => ({
      schemaVersion: "contracts.collab.yjs.ws.v1",
      idempotencyKey: `ui-f22-${Date.now()}`,
      docId: "doc_exec_brief",
      operations: [{ clientId: "editor_1", clock: 1, key: "title", value: "Q4 Architecture" }],
    }),
  },
  {
    id: "R15-F23",
    title: "R37 Embedded Analytics & Executive Dashboards",
    endpoint: "/api/v2/advance_grok/r37-embedded-analytics-executive-dashboards",
    alias: "/api/v2/r15-f23",
    defaultPayload: () => ({
      schemaVersion: "contracts.bi.embed.jwt.v1",
      idempotencyKey: `ui-f23-${Date.now()}`,
      dashboardId: "exec_overview",
      scheduleCron: "0 9 * * 1",
      widgets: ["revenue_arr", "p95_latency", "sla_uptime"],
    }),
    extraAction: { label: "Inspect RS256 JWKS", method: "GET", subPath: "/jwks" },
  },
  {
    id: "R15-F24",
    title: "R01 Deterministic PDF & Branded Report Export",
    endpoint: "/api/v2/advance_grok/r01-deterministic-pdf-branded-report-export",
    alias: "/api/v2/r15-f24",
    defaultPayload: () => ({
      schemaVersion: "contracts.pdf.render.http.v1",
      idempotencyKey: `ui-f24-${Date.now()}`,
      title: "Executive SLA Summary",
      renderer: "chromium",
      pdfaProfile: "PDF/A-1b",
      sections: [{ heading: "Overview", body: "All Batch 5 services operating within SLA." }],
    }),
  },
  {
    id: "R15-F25",
    title: "R16 Feature Flags & Controlled Rollout SDK",
    endpoint: "/api/v2/advance_grok/r16-feature-flags-controlled-rollout-sdk",
    alias: "/api/v2/r15-f25",
    defaultPayload: () => ({
      schemaVersion: "contracts.telemetry.otel.v1",
      idempotencyKey: `ui-f25-${Date.now()}`,
      flagKey: "edge.streaming.v2",
      rolloutPct: 50,
      salt: "r16_rollout_salt",
      variants: ["control", "treatment"],
    }),
  },
];

interface RecordSummary {
  id: string;
  status: string;
  version: number;
}

export function Batch5ControlPlanePage() {
  const [activeId, setActiveId] = useState<Batch5FeatureTab["id"]>("R15-F21");
  const [apiKey, setApiKey] = useState("agk_demo_key");
  const [records, setRecords] = useState<RecordSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const activeFeature =
    BATCH5_FEATURES.find((feature) => feature.id === activeId) ?? BATCH5_FEATURES[0]!;

  const authHeaders = useCallback(
    (): Record<string, string> => ({
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    }),
    [apiKey],
  );

  const loadRecords = useCallback(
    async (cursor?: string) => {
      setBusy(true);
      setStatusMessage(null);
      try {
        const qs = cursor ? `?limit=20&cursor=${encodeURIComponent(cursor)}` : "?limit=20";
        const res = await fetch(`${activeFeature.endpoint}${qs}`, { headers: authHeaders() });
        if (!res.ok) {
          setStatusMessage(`Load failed (${res.status})`);
          return;
        }
        const data = (await res.json()) as { items?: RecordSummary[]; nextCursor?: string | null };
        setRecords(Array.isArray(data.items) ? data.items : []);
        setNextCursor(data.nextCursor ?? null);
      } catch (err) {
        setStatusMessage(err instanceof Error ? err.message : "Network error");
      } finally {
        setBusy(false);
      }
    },
    [activeFeature.endpoint, authHeaders],
  );

  useEffect(() => {
    void loadRecords();
  }, [loadRecords]);

  const handleCreate = async () => {
    setBusy(true);
    setStatusMessage(null);
    try {
      const res = await fetch(activeFeature.endpoint, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(activeFeature.defaultPayload()),
      });
      setStatusMessage(res.ok ? `Created ${activeFeature.id} record (${res.status})` : `Create failed (${res.status})`);
      if (res.ok) {
        await loadRecords();
      }
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Network error");
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyAudit = async () => {
    setBusy(true);
    try {
      const res = await fetch(`${activeFeature.endpoint}/audit/verify`, { headers: authHeaders() });
      const data = (await res.json()) as { valid?: boolean; checkedRows?: number };
      setStatusMessage(
        res.ok
          ? `Audit chain ${data.valid ? "VALID" : "TAMPERED"} (${data.checkedRows ?? 0} rows)`
          : `Audit check failed (${res.status})`,
      );
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Network error");
    } finally {
      setBusy(false);
    }
  };

  const handleExtraAction = async () => {
    if (!activeFeature.extraAction) {
      return;
    }
    setBusy(true);
    try {
      const res = await fetch(`${activeFeature.endpoint}${activeFeature.extraAction.subPath}`, {
        method: activeFeature.extraAction.method,
        headers: authHeaders(),
        ...(activeFeature.extraAction.body ? { body: JSON.stringify(activeFeature.extraAction.body) } : {}),
      });
      setStatusMessage(`${activeFeature.extraAction.label}: HTTP ${res.status}`);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : "Network error");
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: string) => {
    setBusy(true);
    try {
      const res = await fetch(`${activeFeature.endpoint}/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      if (res.ok) {
        setStatusMessage(`Deleted ${id}`);
        await loadRecords();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <main
      aria-label="Performance, CRDT, BI, PDF & Flags Control Plane"
      className="flex h-full min-w-0 flex-1 flex-col gap-4 overflow-y-auto bg-app p-6 text-ink"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline pb-4">
        <div>
          <h1 className="text-lg font-semibold">
            Performance, CRDT, BI, PDF &amp; Flags Control Plane (R15-F21 – R15-F25)
          </h1>
          <p className="text-xs text-ink-secondary">
            Singleflight edge caching, Yjs CRDT co-editing &amp; presence, RS256 embedded BI, deterministic PDF/A export, and MurmurHash3 feature flags.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-xs text-ink-secondary" htmlFor="batch5-api-key">
            API Key
          </label>
          <input
            id="batch5-api-key"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="Bearer agk_..."
            className="rounded border border-hairline bg-card px-2 py-1 text-xs"
          />
        </div>
      </header>

      <nav aria-label="Batch 5 features" className="flex flex-wrap gap-2">
        {BATCH5_FEATURES.map((feature) => (
          <button
            key={feature.id}
            type="button"
            aria-pressed={feature.id === activeFeature.id}
            onClick={() => setActiveId(feature.id)}
            className={`rounded-md border px-3 py-1.5 text-xs font-medium ${
              feature.id === activeFeature.id
                ? "border-ink bg-raised text-ink"
                : "border-hairline bg-card text-ink-secondary hover:text-ink"
            }`}
          >
            {feature.id}: {feature.title}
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
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void loadRecords()}
            className="rounded border border-hairline px-3 py-1 hover:bg-raised disabled:opacity-50"
          >
            Refresh
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleVerifyAudit()}
            className="rounded border border-hairline px-3 py-1 hover:bg-raised disabled:opacity-50"
          >
            Verify Audit Chain
          </button>
          {activeFeature.extraAction ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleExtraAction()}
              className="rounded border border-hairline px-3 py-1 hover:bg-raised disabled:opacity-50"
            >
              {activeFeature.extraAction.label}
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleCreate()}
            className="rounded bg-ink px-3 py-1 text-app disabled:opacity-50"
          >
            Create {activeFeature.id} Record
          </button>
        </div>
      </section>

      {statusMessage ? (
        <div role="status" className="rounded border border-hairline bg-raised px-3 py-2 text-xs">
          {statusMessage}
        </div>
      ) : null}

      {records.length === 0 ? (
        <div className="rounded border border-dashed border-hairline py-8 text-center text-xs text-ink-secondary">
          No {activeFeature.id} records yet. Click “Create {activeFeature.id} Record” to persist one.
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <ul className="divide-y divide-hairline rounded-lg border border-hairline bg-card text-xs">
            {records.map((rec) => (
              <li key={rec.id} className="flex items-center justify-between gap-3 px-3 py-2">
                <div className="flex items-center gap-3">
                  <code>{rec.id}</code>
                  <span>status={rec.status}</span>
                  <span>v{rec.version}</span>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleDelete(rec.id)}
                  className="rounded border border-hairline px-2 py-0.5 hover:bg-raised disabled:opacity-50"
                >
                  Delete
                </button>
              </li>
            ))}
          </ul>
          {nextCursor ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void loadRecords(nextCursor)}
              className="self-end rounded border border-hairline px-3 py-1 text-xs hover:bg-raised disabled:opacity-50"
            >
              Next Page
            </button>
          ) : null}
        </div>
      )}
    </main>
  );
}
