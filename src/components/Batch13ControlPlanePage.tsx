import { useCallback, useState } from "react";

interface FeatureTab {
  id: string;
  label: string;
  endpoint: string;
  alias: string;
  defaultPayload: Record<string, unknown>;
}

interface Batch13Row {
  id: string;
  status: string;
  version: number;
  createdAt?: string;
}

export const BATCH13_FEATURE_TABS: readonly FeatureTab[] = [
  {
    id: "R15-F61",
    label: "R15-F61: Token, Proxy-GB & Browser-Min Circuit-Breaker",
    endpoint: "/api/v2/token-proxy-gb-browser-min-circuit-breaker",
    alias: "/api/v2/r15-f61",
    defaultPayload: {
      idempotencyKey: "ui-f61-001",
      sessionId: "sess-budget-ui",
      tokensUsed: 180_000,
      proxyGbUsed: 2.1,
      browserMinUsed: 32,
      caps: { maxTokens: 250_000, maxProxyGb: 5, maxBrowserMin: 60, alertThresholdPct: 80 },
      autoCheckpointOnKill: true,
    },
  },
  {
    id: "R15-F62",
    label: "R15-F62: Drop-In Playwright/Puppeteer CDP Cloud Grid",
    endpoint: "/api/v2/drop-in-playwright-puppeteer-cdp-cloud-grid",
    alias: "/api/v2/r15-f62",
    defaultPayload: {
      idempotencyKey: "ui-f62-001",
      clientSdk: "playwright",
      browserEngine: "chromium",
      targetOrigin: "https://staging.acme.test",
      reconnectPolicy: { maxRetries: 3, backoffMs: 250 },
    },
  },
  {
    id: "R15-F63",
    label: "R15-F63: File-Upload/Download Malware Quarantine",
    endpoint: "/api/v2/file-upload-download-malware-quarantine",
    alias: "/api/v2/r15-f63",
    defaultPayload: {
      idempotencyKey: "ui-f63-001",
      fileName: "invoice-q4.pdf",
      direction: "download",
      mimeType: "application/pdf",
      contentBase64: "JVBERi0xLjQKMSAwIG9iaiA8PC9UeXBlL0NhdGFsb2c+PgplbmRvYmoK",
      enableCdr: true,
    },
  },
  {
    id: "R15-F64",
    label: "R15-F64: Autonomous WCAG 2.2 Keyboard-Flow Auditor",
    endpoint: "/api/v2/autonomous-wcag-2-2-keyboard-flow-auditor",
    alias: "/api/v2/r15-f64",
    defaultPayload: {
      idempotencyKey: "ui-f64-001",
      targetUrl: "https://staging.acme.test/checkout",
      environment: "staging",
      wcagLevel: "AA",
      readOnlyConfirmed: true,
      focusableNodes: [
        { id: "nav-skip", tag: "a", role: "link", ariaLabel: "Skip to content", focusVisible: true },
        { id: "pay-btn", tag: "button", role: "button", ariaLabel: "Pay now", focusVisible: true },
      ],
    },
  },
  {
    id: "R15-F65",
    label: "R15-F65: NL-to-Playwright CI Test Gen & Flake Healer",
    endpoint: "/api/v2/nl-to-playwright-ci-test-gen-flake-healer",
    alias: "/api/v2/r15-f65",
    defaultPayload: {
      idempotencyKey: "ui-f65-001",
      repoSlug: "acme/web-app",
      prNumber: 142,
      previewUrl: "https://pr-142.preview.acme.test",
      nlPrompt: "Verify user can add item to cart and complete checkout",
      ciTokenScope: "repo:acme/web-app",
      strictDiffMode: true,
    },
  },
];

export function Batch13ControlPlanePage() {
  const [activeTab, setActiveTab] = useState<string>("R15-F61");
  const [apiKey, setApiKey] = useState<string>("");
  const [rows, setRows] = useState<Batch13Row[]>([]);
  const [payloadText, setPayloadText] = useState<string>(
    JSON.stringify(BATCH13_FEATURE_TABS[0].defaultPayload, null, 2),
  );
  const [statusMessage, setStatusMessage] = useState<string>("Ready");
  const [loading, setLoading] = useState<boolean>(false);

  const tab = BATCH13_FEATURE_TABS.find((t) => t.id === activeTab) ?? BATCH13_FEATURE_TABS[0];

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
      const json = (await res.json()) as { ok?: boolean; data?: Batch13Row[]; error?: string };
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
      const json = (await res.json()) as { ok?: boolean; data?: Batch13Row; error?: string };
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
        Advance Grok — Batch 13 Control Plane (R15-F61 to R15-F65)
      </h1>
      <p style={{ color: "#555", marginBottom: 16 }}>
        Cost Circuit-Breaker · CDP Cloud Grid · Malware Quarantine · WCAG 2.2 Auditor · NL-to-Playwright CI Gen
      </p>

      <div style={{ marginBottom: 16, display: "flex", gap: 8, alignItems: "center" }}>
        <label htmlFor="batch13-api-key" style={{ fontWeight: 600 }}>
          Tenant API Key:
        </label>
        <input
          id="batch13-api-key"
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
        {BATCH13_FEATURE_TABS.map((item) => (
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
