import { useCallback, useState } from "react";

interface FeatureTab {
  id: string;
  label: string;
  endpoint: string;
  alias: string;
  samplePayload: Record<string, unknown>;
}

export const BATCH16_FEATURE_TABS: readonly FeatureTab[] = [
  {
    id: "R15-F76",
    label: "SOC2/HIPAA Immutable Session Vault",
    endpoint: "/api/v2/soc2-hipaa-immutable-session-vault",
    alias: "/api/v2/r15-f76",
    samplePayload: {
      idempotencyKey: "ui-f76-demo-001",
      sessionId: "sess-hipaa-ui-001",
      complianceRegime: "SOC2_HIPAA_DUAL",
      retentionYears: 7,
      sessionTranscriptPayload: "Encrypted WORM compliance transcript",
      glacierTierAfterDays: 90,
    },
  },
  {
    id: "R15-F77",
    label: "Recorded-HAR Offline Agent Eval Harness",
    endpoint: "/api/v2/recorded-har-offline-agent-eval-harness",
    alias: "/api/v2/r15-f77",
    samplePayload: {
      idempotencyKey: "ui-f77-demo-001",
      suiteName: "webarena-100-offline",
      taskCount: 100,
      passedTasks: 96,
      durationSeconds: 184,
      frozenClockIso: "2026-06-01T00:00:00Z",
    },
  },
  {
    id: "R15-F78",
    label: "Autonomous Browser-Farm Snapshot Optimizer",
    endpoint: "/api/v2/autonomous-browser-farm-snapshot-optimizer",
    alias: "/api/v2/r15-f78",
    samplePayload: {
      idempotencyKey: "ui-f78-demo-001",
      poolName: "us-east-firecracker-a",
      activeSessions: 82,
      forecastSessions: 95,
      currentWarmVms: 100,
      spikeDetected: false,
      wakeLatencyMs: 185,
    },
  },
  {
    id: "R15-F79",
    label: "Open-Weight AI Model Research (GUI Grounding)",
    endpoint: "/api/v2/open-weight-browser-actuation-gui-grounding",
    alias: "/api/v2/r15-f79",
    samplePayload: {
      idempotencyKey: "ui-f79-demo-001",
      modelId: "os-atlas-pro-7b",
      licenseSpdx: "Apache-2.0",
      quantization: "awq-4bit",
      groundingAccuracyPct: 91.4,
      p95LatencyMs: 240,
      vramGb: 12,
    },
  },
  {
    id: "R15-F80",
    label: "Autonomous Natural-Language AI Execution",
    endpoint: "/api/v2/autonomous-natural-language-ai-execution",
    alias: "/api/v2/r15-f80",
    samplePayload: {
      idempotencyKey: "ui-f80-demo-001",
      naturalLanguageGoal: "Download Q4 invoices from vendor portal and reconcile totals",
      targetOrigin: "https://portal.vendor.example",
      maxSteps: 12,
      requireApprovalForDestructive: true,
      dryRun: false,
    },
  },
];

export function Batch16ControlPlanePage() {
  const [activeTab, setActiveTab] = useState<FeatureTab>(BATCH16_FEATURE_TABS[0]);
  const [apiKey, setApiKey] = useState("");
  const [payloadText, setPayloadText] = useState(() =>
    JSON.stringify(BATCH16_FEATURE_TABS[0].samplePayload, null, 2),
  );
  const [items, setItems] = useState<Array<Record<string, unknown>>>([]);
  const [statusMessage, setStatusMessage] = useState("Ready");
  const [loading, setLoading] = useState(false);

  const authHeaders = useCallback((): Record<string, string> => {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey.trim()) h.Authorization = `Bearer ${apiKey.trim()}`;
    return h;
  }, [apiKey]);

  const handleSelectTab = (tab: FeatureTab) => {
    setActiveTab(tab);
    setPayloadText(JSON.stringify(tab.samplePayload, null, 2));
    setItems([]);
    setStatusMessage(`Switched to ${tab.id}`);
  };

  const handleList = async () => {
    setLoading(true);
    try {
      const res = await fetch(activeTab.endpoint, { headers: authHeaders() });
      const json = (await res.json()) as { items?: Array<Record<string, unknown>> };
      setItems(json.items ?? []);
      setStatusMessage(`GET ${activeTab.endpoint} -> ${res.status}`);
    } catch (err) {
      setStatusMessage(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  };

  const handleCreate = async () => {
    setLoading(true);
    try {
      const res = await fetch(activeTab.endpoint, {
        method: "POST",
        headers: authHeaders(),
        body: payloadText,
      });
      setStatusMessage(`POST ${activeTab.endpoint} -> ${res.status}`);
      if (res.ok) await handleList();
    } catch (err) {
      setStatusMessage(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-4 p-6">
      <header>
        <h1 className="text-xl font-semibold">
          Batch 16 Control Plane (R15-F76 to R15-F80)
        </h1>
        <p className="text-sm text-ink-secondary">
          SOC2/HIPAA Vault, HAR Eval Harness, Snapshot Optimizer, Open-Weight GUI Models, and Autonomous NL AI Execution
        </p>
      </header>
      <div className="flex flex-wrap gap-2">
        {BATCH16_FEATURE_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => handleSelectTab(tab)}
            className="rounded border px-3 py-1.5 text-sm"
          >
            {tab.id}: {tab.label}
          </button>
        ))}
      </div>
      <div className="flex gap-2">
        <input
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="Bearer API key"
          className="flex-1 rounded border px-3 py-1.5 text-sm"
        />
        <button type="button" disabled={loading} onClick={handleList} className="rounded border px-3 py-1.5 text-sm">
          List
        </button>
        <button type="button" disabled={loading} onClick={handleCreate} className="rounded border px-3 py-1.5 text-sm">
          Create
        </button>
      </div>
      <textarea
        value={payloadText}
        onChange={(e) => setPayloadText(e.target.value)}
        rows={8}
        className="w-full rounded border p-2 font-mono text-xs"
      />
      <div className="text-xs text-ink-secondary">{statusMessage}</div>
      <pre className="max-h-64 overflow-auto rounded border p-3 text-xs">
        {JSON.stringify(items, null, 2)}
      </pre>
    </main>
  );
}
