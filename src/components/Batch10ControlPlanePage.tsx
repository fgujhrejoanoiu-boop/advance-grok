import { useCallback, useState } from "react";

interface FeatureTab {
  id: string;
  label: string;
  endpoint: string;
  alias: string;
  defaultPayload: Record<string, unknown>;
}

interface Batch10Row {
  id: string;
  status: string;
  version: number;
  createdAt?: string;
}

const FEATURE_TABS: readonly FeatureTab[] = [
  {
    id: "R15-F46",
    label: "R15-F46: Live WebRTC HITL Takeover",
    endpoint: "/api/v2/advance_grok/live-webrtc-hitl-browser-takeover",
    alias: "/api/v2/r15-f46",
    defaultPayload: {
      idempotencyKey: `ui-f46-${Date.now()}`,
      sessionId: "sess-ui-demo",
      operatorId: "op-ui",
      operatorRole: "operator",
      pauseReason: "payment_step",
      webrtcIceServersCount: 2,
      cdpInputMuxEnabled: true,
      idleSecondsElapsed: 5,
      slaTimeoutSeconds: 120,
      simulateAttachLatencyMs: 92,
    },
  },
  {
    id: "R15-F47",
    label: "R15-F47: Signed Action-Proof Verifier",
    endpoint: "/api/v2/advance_grok/signed-action-proof-replay-verifier",
    alias: "/api/v2/r15-f47",
    defaultPayload: {
      idempotencyKey: `ui-f47-${Date.now()}`,
      runId: "run-proof-ui",
      keyframeHashes: ["a".repeat(64), "b".repeat(64)],
      harDigestSha256: "c".repeat(64),
      rrwebEventsCount: 18,
    },
  },
  {
    id: "R15-F48",
    label: "R15-F48: Parallel Multi-Tab Swarm",
    endpoint: "/api/v2/advance_grok/parallel-multi-tab-extraction-swarm",
    alias: "/api/v2/r15-f48",
    defaultPayload: {
      idempotencyKey: `ui-f48-${Date.now()}`,
      swarmKey: "swarm-ui-10",
      concurrencyCap: 10,
      tabs: [
        { tabId: "tab-1", cookiePartitionId: "jail-1", url: "https://example.test/1", rows: [{ sku: "A1" }] },
        { tabId: "tab-2", cookiePartitionId: "jail-2", url: "https://example.test/2", rows: [{ sku: "A2" }] },
      ],
    },
  },
  {
    id: "R15-F49",
    label: "R15-F49: Autonomous Visual QA Explorer",
    endpoint: "/api/v2/advance_grok/autonomous-visual-web-qa-explorer",
    alias: "/api/v2/r15-f49",
    defaultPayload: {
      idempotencyKey: `ui-f49-${Date.now()}`,
      stagingOrigin: "https://staging.example.test",
      pages: [
        { url: "https://staging.example.test/", domHash: "d".repeat(64), consoleErrors: 0, httpStatus: 200, ssimScore: 0.99 },
      ],
    },
  },
  {
    id: "R15-F50",
    label: "R15-F50: UI-to-API HAR Promotion",
    endpoint: "/api/v2/advance_grok/ui-to-api-promotion-har-auto-discovery",
    alias: "/api/v2/r15-f50",
    defaultPayload: {
      idempotencyKey: `ui-f50-${Date.now()}`,
      appOrigin: "https://app.example.test",
      entries: [
        { method: "GET", path: "/api/orders/12345", status: 200, headers: { Authorization: "Bearer redacted-demo" } },
      ],
    },
  },
];

export function Batch10ControlPlanePage() {
  const [activeTab, setActiveTab] = useState<string>("R15-F46");
  const [apiKey, setApiKey] = useState<string>("");
  const [rows, setRows] = useState<Batch10Row[]>([]);
  const [payloadText, setPayloadText] = useState<string>(
    JSON.stringify(FEATURE_TABS[0].defaultPayload, null, 2),
  );
  const [statusMessage, setStatusMessage] = useState<string>("Ready");
  const [loading, setLoading] = useState<boolean>(false);

  const tab = FEATURE_TABS.find((t) => t.id === activeTab) ?? FEATURE_TABS[0];

  const handleSelectTab = (next: FeatureTab) => {
    setActiveTab(next.id);
    setPayloadText(JSON.stringify(next.defaultPayload, null, 2));
    setRows([]);
    setStatusMessage(`Switched to ${next.id}`);
  };

  const authHeaders = useCallback((): Record<string, string> => {
    const h: Record<string, string> = { "content-type": "application/json" };
    if (apiKey.trim()) {
      h.authorization = `Bearer ${apiKey.trim()}`;
    }
    return h;
  }, [apiKey]);

  const handleRefresh = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(tab.endpoint, { headers: authHeaders() });
      const body = (await res.json()) as { ok?: boolean; data?: Batch10Row[]; error?: string };
      if (!res.ok || !body.ok) {
        setStatusMessage(`GET ${tab.id} failed (${res.status}): ${body.error ?? "error"}`);
        return;
      }
      setRows(body.data ?? []);
      setStatusMessage(`Loaded ${(body.data ?? []).length} record(s) from ${tab.id}`);
    } catch (err) {
      setStatusMessage(`Network error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [authHeaders, tab.endpoint, tab.id]);

  const handleCreate = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(tab.endpoint, {
        method: "POST",
        headers: authHeaders(),
        body: payloadText,
      });
      const body = (await res.json()) as { ok?: boolean; data?: Batch10Row; error?: string };
      if (!res.ok || !body.ok) {
        setStatusMessage(`POST ${tab.id} failed (${res.status}): ${body.error ?? "error"}`);
        return;
      }
      setStatusMessage(`Created ${body.data?.id ?? tab.id} (status ${res.status})`);
      await handleRefresh();
    } catch (err) {
      setStatusMessage(`Network error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [authHeaders, handleRefresh, payloadText, tab.endpoint, tab.id]);

  const handleDelete = useCallback(
    async (id: string) => {
      setLoading(true);
      try {
        const res = await fetch(`${tab.endpoint}/${encodeURIComponent(id)}`, {
          method: "DELETE",
          headers: authHeaders(),
        });
        if (!res.ok) {
          setStatusMessage(`DELETE ${id} failed (${res.status})`);
          return;
        }
        setStatusMessage(`Deleted ${id}`);
        await handleRefresh();
      } catch (err) {
        setStatusMessage(`Network error: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setLoading(false);
      }
    },
    [authHeaders, handleRefresh, tab.endpoint],
  );

  return (
    <section className="mx-auto max-w-6xl space-y-4 p-6">
      <header className="space-y-1">
        <h1 className="text-xl font-semibold">
          Advance Grok Batch 10 Control Plane (R15-F46 to R15-F50)
        </h1>
        <p className="text-sm text-neutral-500">
          Live WebRTC HITL takeover, Ed25519 action-proof verifier, parallel multi-tab swarm,
          autonomous visual QA explorer, and UI-to-API HAR promotion.
        </p>
      </header>

      <div className="flex flex-wrap gap-2">
        {FEATURE_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => handleSelectTab(item)}
            className={`rounded border px-3 py-1.5 text-sm ${
              item.id === tab.id ? "border-neutral-900 bg-neutral-900 text-white" : "border-neutral-300"
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-3 rounded border border-neutral-200 p-3">
        <label htmlFor="batch10-api-key" className="text-sm font-medium">
          Tenant API Key
        </label>
        <input
          id="batch10-api-key"
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="ag_live_..."
          className="min-w-[260px] rounded border border-neutral-300 px-2 py-1 text-sm"
        />
        <button
          type="button"
          disabled={loading}
          onClick={() => {
            void handleRefresh();
          }}
          className="rounded border border-neutral-300 px-3 py-1 text-sm"
        >
          Refresh
        </button>
        <button
          type="button"
          disabled={loading}
          onClick={() => {
            void handleCreate();
          }}
          className="rounded bg-neutral-900 px-3 py-1 text-sm text-white"
        >
          Create {tab.id}
        </button>
        <span className="text-xs text-neutral-500">{statusMessage}</span>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-2 rounded border border-neutral-200 p-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium">Request Payload ({tab.alias})</h2>
          </div>
          <textarea
            value={payloadText}
            onChange={(e) => setPayloadText(e.target.value)}
            rows={12}
            className="w-full rounded border border-neutral-300 p-2 font-mono text-xs"
          />
        </div>

        <div className="space-y-2 rounded border border-neutral-200 p-3">
          <h2 className="text-sm font-medium">Tenant Records ({rows.length})</h2>
          {rows.length === 0 ? (
            <p className="text-xs text-neutral-500">No records loaded yet.</p>
          ) : (
            <ul className="space-y-2">
              {rows.map((row) => (
                <li
                  key={row.id}
                  className="flex items-center justify-between rounded border border-neutral-200 px-2 py-1.5 text-xs"
                >
                  <div>
                    <span className="font-mono">{row.id}</span>{" "}
                    <span className="text-neutral-500">
                      [{row.status}] v{row.version}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void handleDelete(row.id);
                    }}
                    className="rounded border border-red-300 px-2 py-0.5 text-red-700"
                  >
                    Delete
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
