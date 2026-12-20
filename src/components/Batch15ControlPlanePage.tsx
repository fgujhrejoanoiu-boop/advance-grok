import { useCallback, useState } from "react";

interface FeatureTab {
  id: string;
  label: string;
  endpoint: string;
  alias: string;
  defaultPayload: Record<string, unknown>;
}

interface Batch15Row {
  id: string;
  status: string;
  version: number;
  createdAt?: string;
}

export const BATCH15_FEATURE_TABS: readonly FeatureTab[] = [
  {
    id: "R15-F71",
    label: "R15-F71: Desktop Local Headed-Browser Companion",
    endpoint: "/api/v2/desktop-local-headed-browser-companion",
    alias: "/api/v2/r15-f71",
    defaultPayload: {
      idempotencyKey: "ui-f71-001",
      deviceId: "macbook-corp-01",
      intranetTargetUrl: "https://intranet.acme.local/sap",
      localCdpPort: 9222,
      plannerMode: "local",
      vpnSsoTokenPayload: "sealed-on-submit",
      focusLockEnabled: true,
    },
  },
  {
    id: "R15-F72",
    label: "R15-F72: Visual & DOM Prompt-Injection Sanitizer",
    endpoint: "/api/v2/visual-dom-prompt-injection-sanitizer",
    alias: "/api/v2/r15-f72",
    defaultPayload: {
      idempotencyKey: "ui-f72-001",
      sourceUrl: "https://vendor.example/quote",
      domHtml: "<div><h1>Quote</h1><p>Total: $500</p></div>",
      strictDataFence: true,
    },
  },
  {
    id: "R15-F73",
    label: "R15-F73: Multi-Tenant Fair-Share Pool & Preemption",
    endpoint: "/api/v2/multi-tenant-fair-share-pool-preemption",
    alias: "/api/v2/r15-f73",
    defaultPayload: {
      idempotencyKey: "ui-f73-001",
      workloadClass: "interactive",
      requestedSlots: 2,
      poolQuotaSlots: 8,
      activeClusterUtilizationPct: 88,
      tenantWeight: 2,
      preemptibleBatchRunId: "batch-run-44",
    },
  },
  {
    id: "R15-F74",
    label: "R15-F74: Compliant Challenge/CAPTCHA Human Queue",
    endpoint: "/api/v2/compliant-challenge-captcha-human-queue",
    alias: "/api/v2/r15-f74",
    defaultPayload: {
      idempotencyKey: "ui-f74-001",
      sessionId: "sess-captcha-ui",
      challengeType: "turnstile",
      queueDepth: 2,
      targetHandbackSeconds: 18,
      rejectIllegalBypass: true,
    },
  },
  {
    id: "R15-F75",
    label: "R15-F75: Adaptive Viewport Tiling & Token Compressor",
    endpoint: "/api/v2/adaptive-viewport-tiling-token-compressor",
    alias: "/api/v2/r15-f75",
    defaultPayload: {
      idempotencyKey: "ui-f75-001",
      viewportLabel: "4k-checkout",
      widthPx: 3840,
      heightPx: 2160,
      originalTokens: 2400,
      webpDiffEnabled: true,
      axTreeOverlayEnabled: true,
      roiBoxes: [{ label: "pay-btn", x: 1200, y: 800, width: 240, height: 64 }],
    },
  },
];

export function Batch15ControlPlanePage() {
  const [activeTab, setActiveTab] = useState<string>("R15-F71");
  const [apiKey, setApiKey] = useState<string>("");
  const [rows, setRows] = useState<Batch15Row[]>([]);
  const [payloadText, setPayloadText] = useState<string>(
    JSON.stringify(BATCH15_FEATURE_TABS[0].defaultPayload, null, 2),
  );
  const [statusMessage, setStatusMessage] = useState<string>("Ready");
  const [loading, setLoading] = useState<boolean>(false);

  const tab = BATCH15_FEATURE_TABS.find((t) => t.id === activeTab) ?? BATCH15_FEATURE_TABS[0];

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
      const json = (await res.json()) as { ok?: boolean; data?: Batch15Row[]; error?: string };
      if (!res.ok || !json.ok) {
        setStatusMessage(`Error ${res.status}: ${json.error ?? "Request failed"}`);
        return;
      }
      setRows(Array.isArray(json.data) ? json.data : []);
      setStatusMessage(`Loaded ${Array.isArray(json.data) ? json.data.length : 0} records`);
    } catch (err) {
      setStatusMessage(`Network error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [authHeaders, tab.endpoint]);

  const handleCreate = useCallback(async () => {
    setLoading(true);
    try {
      const parsed = JSON.parse(payloadText) as Record<string, unknown>;
      const res = await fetch(tab.endpoint, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(parsed),
      });
      const json = (await res.json()) as { ok?: boolean; data?: Batch15Row; error?: string };
      if (!res.ok || !json.ok) {
        setStatusMessage(`Create failed (${res.status}): ${json.error ?? "Validation error"}`);
        return;
      }
      setStatusMessage(`Created ${json.data?.id ?? "record"} (${json.data?.status ?? "ok"})`);
      await handleRefresh();
    } catch (err) {
      setStatusMessage(`Create error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [authHeaders, handleRefresh, payloadText, tab.endpoint]);

  const handleDelete = useCallback(
    async (id: string) => {
      setLoading(true);
      try {
        const res = await fetch(`${tab.endpoint}/${encodeURIComponent(id)}`, {
          method: "DELETE",
          headers: authHeaders(),
        });
        if (!res.ok) {
          setStatusMessage(`Delete failed (${res.status})`);
          return;
        }
        setStatusMessage(`Deleted ${id}`);
        await handleRefresh();
      } catch (err) {
        setStatusMessage(`Delete error: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setLoading(false);
      }
    },
    [authHeaders, handleRefresh, tab.endpoint],
  );

  return (
    <div style={{ padding: 24, maxWidth: 1120, margin: "0 auto", fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ fontSize: 22, fontWeight: 700, marginBottom: 8 }}>
        Advance Grok — Batch 15 Control Plane (R15-F71 to R15-F75)
      </h1>
      <p style={{ color: "#555", marginBottom: 16 }}>
        Desktop Companion · IPI Sanitizer · Fair-Share Pool · Compliant CAPTCHA Queue · Viewport Tiler
      </p>

      <div style={{ marginBottom: 16, display: "flex", gap: 8, alignItems: "center" }}>
        <label htmlFor="batch15-api-key" style={{ fontWeight: 600 }}>
          Tenant API Key:
        </label>
        <input
          id="batch15-api-key"
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="Bearer token (agk_...)"
          style={{ flex: 1, padding: "6px 10px", border: "1px solid #ccc", borderRadius: 6 }}
        />
        <button type="button" onClick={handleRefresh} disabled={loading}>
          Refresh
        </button>
      </div>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}>
        {BATCH15_FEATURE_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => handleSelectTab(item)}
            style={{
              padding: "6px 12px",
              borderRadius: 6,
              border: "1px solid #cbd5e1",
              background: item.id === activeTab ? "#0f172a" : "#f8fafc",
              color: item.id === activeTab ? "#fff" : "#0f172a",
              cursor: "pointer",
            }}
          >
            {item.id}
          </button>
        ))}
      </div>

      <section style={{ marginBottom: 20 }}>
        <h2 style={{ fontSize: 16, fontWeight: 600, marginBottom: 4 }}>{tab.label}</h2>
        <div style={{ fontSize: 12, color: "#64748b", marginBottom: 8 }}>
          Endpoint: <code>{tab.endpoint}</code> · Alias: <code>{tab.alias}</code>
        </div>
        <textarea
          aria-label="Request Payload JSON"
          value={payloadText}
          onChange={(e) => setPayloadText(e.target.value)}
          rows={10}
          style={{ width: "100%", fontFamily: "monospace", fontSize: 12, padding: 10 }}
        />
        <div style={{ marginTop: 8, display: "flex", gap: 12, alignItems: "center" }}>
          <button type="button" onClick={handleCreate} disabled={loading}>
            Submit {tab.id}
          </button>
          <span role="status">{statusMessage}</span>
        </div>
      </section>

      <section>
        <h3 style={{ fontSize: 15, fontWeight: 600, marginBottom: 8 }}>Tenant Records ({rows.length})</h3>
        {rows.length === 0 ? (
          <p style={{ color: "#64748b" }}>No records loaded.</p>
        ) : (
          <ul style={{ listStyle: "none", padding: 0 }}>
            {rows.map((row) => (
              <li
                key={row.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  padding: "8px 12px",
                  border: "1px solid #e2e8f0",
                  borderRadius: 6,
                  marginBottom: 6,
                }}
              >
                <span>
                  <strong>{row.id}</strong> — {row.status} (v{row.version})
                </span>
                <button type="button" onClick={() => handleDelete(row.id)} disabled={loading}>
                  Delete
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
