import { useCallback, useState } from "react";

interface Batch7TabConfig {
  id: "f31" | "f32" | "f33" | "f34" | "f35";
  featureId: string;
  label: string;
  endpoint: string;
  samplePayload: Record<string, unknown>;
}

const BATCH7_TABS: readonly Batch7TabConfig[] = [
  {
    id: "f31",
    featureId: "R15-F31",
    label: "Air-Gapped Sovereign Bundle",
    endpoint: "/api/v2/advance_grok/air-gapped-sovereign-docker-helm-bundle",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f31-001",
      releaseTag: "v2.4.0-sovereign",
      clusterProfile: "eks-airgap",
      internalRegistryHost: "registry.internal.corp",
      egressBlocked: true,
      replicas: 3,
      images: [
        {
          name: "control-plane",
          repository: "advance-grok/control-plane",
          digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
      ],
    },
  },
  {
    id: "f32",
    featureId: "R15-F32",
    label: "Sandboxed Plugin Runtime",
    endpoint: "/api/v2/advance_grok/sandboxed-plugin-marketplace-hook-runtime",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f32-001",
      pluginId: "plugin.crm.enricher",
      pluginVersion: "1.2.0",
      hookName: "onLeadCaptured",
      capabilities: ["read:context"],
      codeDigest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    },
  },
  {
    id: "f33",
    featureId: "R15-F33",
    label: "Full i18n, RTL & Compliance",
    endpoint: "/api/v2/advance_grok/full-i18n-rtl-regional-compliance-pack",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f33-001",
      locale: "ar-SA",
      regionCode: "MENA",
      messages: { welcome: "مرحبا بك في النظام" },
      complianceFrameworks: ["PDPL"],
    },
  },
  {
    id: "f34",
    featureId: "R15-F34",
    label: "Offline-First PWA & Push",
    endpoint: "/api/v2/advance_grok/offline-first-responsive-pwa-push-alerts",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f34-001",
      deviceId: "pwa-device-01",
      cursorToken: "cursor-0001",
      mutations: [{ opId: "op-1", entity: "task", action: "upsert", clientTimestampMs: 1700000000000 }],
    },
  },
  {
    id: "f35",
    featureId: "R15-F35",
    label: "Autonomous Domain Agent v2",
    endpoint: "/api/v2/advance_grok/self-optimizing-autonomous-domain-agent-v2",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f35-001",
      objective: "Audit quarterly pipeline conversion drift",
      domain: "revops",
      maxSteps: 6,
      maxTokenBudget: 8000,
    },
  },
];

export function Batch7ControlPlanePage() {
  const [activeTab, setActiveTab] = useState<Batch7TabConfig["id"]>("f31");
  const [apiKey, setApiKey] = useState("");
  const [records, setRecords] = useState<Array<Record<string, unknown>>>([]);
  const [statusMessage, setStatusMessage] = useState("Ready");
  const [busy, setBusy] = useState(false);

  const currentTab = BATCH7_TABS.find((t) => t.id === activeTab) ?? BATCH7_TABS[0];

  const authHeaders = useCallback((): Record<string, string> => {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey.trim()) {
      h.Authorization = `Bearer ${apiKey.trim()}`;
    }
    return h;
  }, [apiKey]);

  const handleRefresh = useCallback(async () => {
    setBusy(true);
    setStatusMessage(`Loading ${currentTab.featureId} records...`);
    try {
      const res = await fetch(currentTab.endpoint, { headers: authHeaders() });
      const body = (await res.json()) as {
        ok?: boolean;
        data?: Array<Record<string, unknown>>;
        error?: string;
      };
      if (!res.ok) {
        setStatusMessage(`Error ${res.status}: ${body.error ?? "Request failed"}`);
        return;
      }
      setRecords(Array.isArray(body.data) ? body.data : []);
      setStatusMessage(
        `Loaded ${Array.isArray(body.data) ? body.data.length : 0} ${currentTab.featureId} records`,
      );
    } catch (err) {
      setStatusMessage(`Network error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, [authHeaders, currentTab]);

  const handleCreate = useCallback(async () => {
    setBusy(true);
    setStatusMessage(`Creating ${currentTab.featureId} record...`);
    try {
      const payload = {
        ...currentTab.samplePayload,
        idempotencyKey: `${currentTab.id}-${Date.now()}`,
      };
      const res = await fetch(currentTab.endpoint, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(payload),
      });
      const body = (await res.json()) as {
        ok?: boolean;
        data?: Record<string, unknown>;
        error?: string;
      };
      if (!res.ok) {
        setStatusMessage(`Create failed (${res.status}): ${body.error ?? "Unknown error"}`);
        return;
      }
      if (body.data) {
        setRecords((prev) => [body.data as Record<string, unknown>, ...prev]);
      }
      setStatusMessage(`Created ${currentTab.featureId} record`);
    } catch (err) {
      setStatusMessage(`Network error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, [authHeaders, currentTab]);

  const handleDelete = useCallback(
    async (id: string) => {
      setBusy(true);
      try {
        const res = await fetch(`${currentTab.endpoint}/${encodeURIComponent(id)}`, {
          method: "DELETE",
          headers: authHeaders(),
        });
        if (!res.ok) {
          setStatusMessage(`Delete failed (${res.status})`);
          return;
        }
        setRecords((prev) => prev.filter((r) => String(r.id) !== id));
        setStatusMessage(`Deleted ${id}`);
      } finally {
        setBusy(false);
      }
    },
    [authHeaders, currentTab],
  );

  return (
    <section
      data-testid="batch7-control-plane"
      className="flex h-full w-full flex-col gap-4 overflow-auto p-6 text-sm"
    >
      <header className="flex flex-col gap-1 border-b pb-3">
        <h1 className="text-lg font-semibold">
          Advance Grok Batch 7 Control Plane (R15-F31 to R15-F35)
        </h1>
        <p className="text-xs opacity-75">
          Air-Gapped Sovereign Bundle, Sandboxed Plugin Runtime, Full i18n/RTL Compliance, Offline-First PWA, and Autonomous Domain Agent v2.
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs font-medium" htmlFor="batch7-api-key">
          Tenant API Key
        </label>
        <input
          id="batch7-api-key"
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="Bearer API key"
          className="rounded border px-2 py-1 text-xs"
        />
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleRefresh()}
          className="rounded border px-3 py-1 text-xs font-medium"
        >
          Refresh
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleCreate()}
          className="rounded border px-3 py-1 text-xs font-medium"
        >
          Create {currentTab.featureId}
        </button>
      </div>

      <nav className="flex flex-wrap gap-2" aria-label="Batch 7 feature tabs">
        {BATCH7_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => {
              setActiveTab(tab.id);
              setRecords([]);
              setStatusMessage(`Selected ${tab.featureId}`);
            }}
            className={`rounded border px-3 py-1 text-xs ${
              tab.id === activeTab ? "font-semibold underline" : "opacity-80"
            }`}
          >
            {tab.featureId}: {tab.label}
          </button>
        ))}
      </nav>

      <div className="rounded border p-2 text-xs" role="status">
        {statusMessage}
      </div>

      <div className="flex flex-col gap-2">
        {records.length === 0 ? (
          <p className="text-xs opacity-70">
            No records loaded yet for {currentTab.featureId}. Enter your tenant API key and click Refresh or Create.
          </p>
        ) : (
          records.map((rec) => {
            const id = String(rec.id ?? "");
            return (
              <div
                key={id}
                className="flex items-center justify-between gap-2 rounded border p-2 text-xs"
              >
                <div className="flex flex-col">
                  <span className="font-mono font-medium">{id}</span>
                  <span className="opacity-75">
                    status={String(rec.status ?? "unknown")} version={String(rec.version ?? 1)}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleDelete(id)}
                  className="rounded border px-2 py-1 text-xs"
                >
                  Delete
                </button>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
