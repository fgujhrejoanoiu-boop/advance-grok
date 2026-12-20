import { useCallback, useState } from "react";

interface Batch9TabConfig {
  id: "f41" | "f42" | "f43" | "f44" | "f45";
  featureId: string;
  label: string;
  endpoint: string;
  samplePayload: Record<string, unknown>;
}

const BATCH9_TABS: readonly Batch9TabConfig[] = [
  {
    id: "f41",
    featureId: "R15-F41",
    label: "AXTree-First + VLM Fallback",
    endpoint: "/api/v2/advance_grok/axtree-first-selective-vlm-fallback",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f41-001",
      pageUrl: "https://portal.example.com/checkout",
      targetIntent: "Submit Order",
      axNodes: [
        {
          nodeId: "ax-btn-1",
          role: "button",
          name: "Submit Order",
          isCanvas: false,
          bbox: { x: 100, y: 200, w: 120, h: 40 },
        },
      ],
    },
  },
  {
    id: "f42",
    featureId: "R15-F42",
    label: "Action-Graph Cached Replay",
    endpoint: "/api/v2/advance_grok/deterministic-action-graph-cached-replay",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f42-001",
      portalKey: "erp.invoices.v1",
      nodes: [
        { id: "n1", action: "navigate", selector: "https://erp.example.com", dependsOn: [] },
        { id: "n2", action: "click", selector: "button[data-testid='export']", dependsOn: ["n1"] },
      ],
      cacheHit: true,
    },
  },
  {
    id: "f43",
    featureId: "R15-F43",
    label: "Self-Healing Selector Repair",
    endpoint: "/api/v2/advance_grok/self-healing-semantic-selector-auto-repair",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f43-001",
      brokenSelector: "#old-submit-btn",
      expectedAxRole: "button",
      expectedAccessibleName: "Submit Invoice",
      previousBbox: { x: 100, y: 200, w: 120, h: 40 },
      candidates: [
        {
          selector: "button[data-action='submit-invoice']",
          axRole: "button",
          accessibleName: "Submit Invoice",
          bbox: { x: 102, y: 200, w: 120, h: 40 },
          tagMatches: true,
        },
      ],
      minConfidence: 0.94,
    },
  },
  {
    id: "f44",
    featureId: "R15-F44",
    label: "Firecracker Micro-VM Pool",
    endpoint: "/api/v2/advance_grok/firecracker-micro-vm-chromium-pool",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f44-001",
      snapshotId: "snap-chromium-132-v1",
      isolationProfile: "finserv_strict",
      vcpuCount: 2,
      memoryMib: 1024,
      cowMemoryPool: true,
      measuredWakeMs: 185,
    },
  },
  {
    id: "f45",
    featureId: "R15-F45",
    label: "Zero-Exposure Blind-Fill Vault",
    endpoint: "/api/v2/advance_grok/zero-exposure-credential-injection-vault",
    samplePayload: {
      schemaVersion: "internal.core.v1",
      idempotencyKey: "ui-f45-001",
      secretRef: "<SECRET_REF:ERP_ADMIN_PASS>",
      targetOrigin: "https://erp.example.com",
      fieldSelector: "input[type='password']",
      credentialPlaintext: "s3cr3t-blind-fill-token",
    },
  },
];

export function Batch9ControlPlanePage() {
  const [activeTab, setActiveTab] = useState<Batch9TabConfig["id"]>("f41");
  const [apiKey, setApiKey] = useState("");
  const [records, setRecords] = useState<Array<Record<string, unknown>>>([]);
  const [statusMessage, setStatusMessage] = useState("Ready");
  const [busy, setBusy] = useState(false);

  const currentTab = BATCH9_TABS.find((t) => t.id === activeTab) ?? BATCH9_TABS[0];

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
      data-testid="batch9-control-plane"
      className="flex h-full w-full flex-col gap-4 overflow-auto p-6 text-sm"
    >
      <header className="flex flex-col gap-1 border-b pb-3">
        <h1 className="text-lg font-semibold">
          Advance Grok Batch 9 Control Plane (R15-F41 to R15-F45)
        </h1>
        <p className="text-xs opacity-75">
          AXTree-First + VLM Fallback, Deterministic Action-Graph Replay, Self-Healing Selectors, Firecracker Micro-VM Pool, and Blind-Fill Vault.
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs font-medium" htmlFor="batch9-api-key">
          Tenant API Key
        </label>
        <input
          id="batch9-api-key"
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

      <nav className="flex flex-wrap gap-2" aria-label="Batch 9 feature tabs">
        {BATCH9_TABS.map((tab) => (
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
