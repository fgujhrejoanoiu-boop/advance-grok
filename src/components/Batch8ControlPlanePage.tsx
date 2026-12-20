import { useCallback, useState } from "react";

interface Batch8TabConfig {
  id: "f36" | "f37" | "f38" | "f39" | "f40";
  featureId: string;
  label: string;
  endpoint: string;
  samplePayload: Record<string, unknown>;
}

const BATCH8_TABS: readonly Batch8TabConfig[] = [
  {
    id: "f36",
    featureId: "R15-F36",
    label: "Multi-Region Geo-Replication",
    endpoint: "/api/v2/advance_grok/active-active-multi-region-geo-replication",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f36-001",
      homeRegion: "us-east-1",
      replicaRegions: ["us-west-2", "eu-central-1"],
      conflictPolicy: "lww_hlc",
      dataResidencyStrict: false,
    },
  },
  {
    id: "f37",
    featureId: "R15-F37",
    label: "Cross-Org Federation & Marketplace",
    endpoint: "/api/v2/advance_grok/cross-org-federated-sharing-data-marketplace",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f37-001",
      partnerOrgId: "org-partner-acme",
      requestedCapabilities: ["dataset.read", "events.subscribe"],
      supportedCapabilities: ["dataset.read", "events.subscribe", "aggregates.query"],
      rebacScope: "read_dataset",
      ttlHours: 24,
    },
  },
  {
    id: "f38",
    featureId: "R15-F38",
    label: "Standalone Web App (L1 SaaS)",
    endpoint: "/api/v2/advance_grok/standalone-web-application",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f38-001",
      userId: "user-001",
      billingTier: "pro",
      activeRoute: "/runs",
      lcpMs: 620,
      clsScore: 0.02,
      inpMs: 45,
      onboardingStep: "connect_workspace",
    },
  },
  {
    id: "f39",
    featureId: "R15-F39",
    label: "Standalone Desktop App (Tauri 2)",
    endpoint: "/api/v2/advance_grok/standalone-desktop-application",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f39-001",
      platformOs: "macos",
      deviceId: "macbook-pro-01",
      airGappedMode: false,
      killSwitchHotkey: "CmdOrCtrl+Shift+Escape",
      watchedFolders: ["/Users/operator/Documents/Inbox"],
      browserProfileSecret: "local-profile-vault-token-v1",
      appVersion: "2.0.0",
    },
  },
  {
    id: "f40",
    featureId: "R15-F40",
    label: "Final Platform Integration (P3)",
    endpoint: "/api/v2/advance_grok/final-platform-integration",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f40-001",
      targetPlatform: "P3_KESTREL_AGENTIC_OS",
      waveId: "wave-2-q8-28",
      participatingRepos: ["R03", "R07", "R08", "R11", "R15", "R25", "R38", "R40"],
      oidcIssuer: "https://idp.kestrel.internal",
      requireStandaloneGuarantee: true,
    },
  },
];

export function Batch8ControlPlanePage() {
  const [activeTab, setActiveTab] = useState<Batch8TabConfig["id"]>("f36");
  const [apiKey, setApiKey] = useState("");
  const [records, setRecords] = useState<Array<Record<string, unknown>>>([]);
  const [statusMessage, setStatusMessage] = useState("Ready");
  const [busy, setBusy] = useState(false);

  const currentTab = BATCH8_TABS.find((t) => t.id === activeTab) ?? BATCH8_TABS[0];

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
      data-testid="batch8-control-plane"
      className="flex h-full w-full flex-col gap-4 overflow-auto p-6 text-sm"
    >
      <header className="flex flex-col gap-1 border-b pb-3">
        <h1 className="text-lg font-semibold">
          Advance Grok Batch 8 Control Plane (R15-F36 to R15-F40)
        </h1>
        <p className="text-xs opacity-75">
          Multi-Region Geo-Replication, Cross-Org Federation, Standalone Web App, Tauri 2 Desktop Companion, and Final Platform Integration.
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs font-medium" htmlFor="batch8-api-key">
          Tenant API Key
        </label>
        <input
          id="batch8-api-key"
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

      <nav className="flex flex-wrap gap-2" aria-label="Batch 8 feature tabs">
        {BATCH8_TABS.map((tab) => (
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
