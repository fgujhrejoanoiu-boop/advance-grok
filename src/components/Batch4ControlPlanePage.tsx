import { useCallback, useEffect, useState } from "react";

export interface Batch4FeatureTab {
  id: "R15-F16" | "R15-F17" | "R15-F18" | "R15-F19" | "R15-F20";
  title: string;
  endpoint: string;
  alias: string;
  defaultPayload: () => Record<string, unknown>;
  extraAction?: { label: string; method: "GET" | "POST"; subPath: string; body?: Record<string, unknown> };
}

export const BATCH4_FEATURES: readonly Batch4FeatureTab[] = [
  {
    id: "R15-F16",
    title: "Frozen v1.0 OpenAPI/gRPC & Typed Client SDKs",
    endpoint: "/api/v2/advance_grok/frozen-v1-0-openapi-grpc-typed-client-sdks",
    alias: "/api/v2/r15-f16",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f16-${Date.now()}`,
      label: "Control Plane SDK Grant",
      scopes: ["r15:read", "sdk:codegen"],
      contractVersion: "v1.0.0",
      ttlDays: 90,
      sdkTargets: ["typescript", "grpc-proto"],
    }),
    extraAction: { label: "Inspect Frozen Spec", method: "GET", subPath: "/spec" },
  },
  {
    id: "R15-F17",
    title: "Postgres/Object-Store Partitioning & Backup",
    endpoint: "/api/v2/advance_grok/postgres-object-store-partitioning-backup",
    alias: "/api/v2/r15-f17",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f17-${Date.now()}`,
      tableName: "tenant_audit_events",
      timeRangeKey: "2026-12",
      shardCount: 64,
      retentionDays: 90,
      objectStoreBucket: "s3://advance-grok-backups",
    }),
  },
  {
    id: "R15-F18",
    title: "R08 Zero-Knowledge E2EE Sensitive Vault Mode",
    endpoint: "/api/v2/advance_grok/r08-zero-knowledge-e2ee-sensitive-vault-mode",
    alias: "/api/v2/r15-f18",
    defaultPayload: () => ({
      schemaVersion: "contracts.auth.rebac.grpc.v1",
      idempotencyKey: `ui-f18-${Date.now()}`,
      vaultKeyId: "vk_tenant_primary_v1",
      plaintextSecret: "demo-vault-token-payload",
      classification: "credential",
      subjectId: "operator_primary",
    }),
  },
  {
    id: "R15-F19",
    title: "Zero-Friction Importer & Interactive Templates",
    endpoint: "/api/v2/advance_grok/zero-friction-importer-interactive-templates",
    alias: "/api/v2/r15-f19",
    defaultPayload: () => ({
      schemaVersion: "internal.core.v1",
      idempotencyKey: `ui-f19-${Date.now()}`,
      templateId: "saas-browser-bot",
      sourceFormat: "json",
      rawPayload: JSON.stringify([{ name: "step_1", action: "navigate", url: "https://example.com" }]),
      lcpMs: 380,
    }),
    extraAction: { label: "Load Starter Templates", method: "GET", subPath: "/templates" },
  },
  {
    id: "R15-F20",
    title: "Stripe/Usage Metering & Self-Serve Billing",
    endpoint: "/api/v2/advance_grok/stripe-usage-metering-self-serve-billing",
    alias: "/api/v2/r15-f20",
    defaultPayload: () => ({
      schemaVersion: "contracts.telemetry.otel.v1",
      idempotencyKey: `ui-f20-${Date.now()}`,
      planTier: "pro",
      billingWindow: "2026-12",
    }),
  },
];

interface RecordSummary {
  id: string;
  status: string;
  version: number;
  auditChecksum?: string;
}

export function Batch4ControlPlanePage() {
  const [activeId, setActiveId] = useState<Batch4FeatureTab["id"]>("R15-F16");
  const [apiKey, setApiKey] = useState("agk_demo_key");
  const [records, setRecords] = useState<RecordSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const activeFeature =
    BATCH4_FEATURES.find((feature) => feature.id === activeId) ?? BATCH4_FEATURES[0]!;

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
      aria-label="SDK, Storage, E2EE & Billing Control Plane"
      className="flex h-full min-w-0 flex-1 flex-col gap-4 overflow-y-auto bg-app p-6 text-ink"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-hairline pb-4">
        <div>
          <h1 className="text-lg font-semibold">
            SDK, Storage, E2EE &amp; Billing Control Plane (R15-F16 – R15-F20)
          </h1>
          <p className="text-xs text-ink-secondary">
            Frozen v1.0 OpenAPI/gRPC SDK grants, Postgres partitioning &amp; PITR backups, zero-knowledge AES-256-GCM vault, onboarding importer, and Stripe usage metering.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-xs text-ink-secondary" htmlFor="batch4-api-key">
            API Key
          </label>
          <input
            id="batch4-api-key"
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="Bearer agk_..."
            className="rounded border border-hairline bg-card px-2 py-1 text-xs"
          />
        </div>
      </header>

      <nav aria-label="Batch 4 features" className="flex flex-wrap gap-2">
        {BATCH4_FEATURES.map((feature) => (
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
