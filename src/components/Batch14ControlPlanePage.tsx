import { useCallback, useState } from "react";

interface FeatureTab {
  id: string;
  label: string;
  endpoint: string;
  alias: string;
  defaultPayload: Record<string, unknown>;
}

interface Batch14Row {
  id: string;
  status: string;
  version: number;
  createdAt?: string;
}

export const BATCH14_FEATURE_TABS: readonly FeatureTab[] = [
  {
    id: "R15-F66",
    label: "R15-F66: Sovereign Geo-Pinned & Dedicated-IP Egress",
    endpoint: "/api/v2/sovereign-geo-pinned-dedicated-ip-egress",
    alias: "/api/v2/r15-f66",
    defaultPayload: {
      idempotencyKey: "ui-f66-001",
      regionCode: "eu-central-1",
      targetPortalHost: "erp.acme.eu",
      corporateAllowlistCidrs: ["10.42.0.0/16"],
      preferDirectVpcNat: true,
    },
  },
  {
    id: "R15-F67",
    label: "R15-F67: Smart DOM-Mutation & Network-Idle Sync",
    endpoint: "/api/v2/smart-dom-mutation-network-idle-sync",
    alias: "/api/v2/r15-f67",
    defaultPayload: {
      idempotencyKey: "ui-f67-001",
      sessionId: "sess-idle-ui",
      targetUrl: "https://app.acme.test/orders",
      quietWindowMs: 300,
      domMutations: [{ timestampMs: 120, type: "childList", targetSelector: "#orders-table" }],
      networkRequests: [
        { url: "https://app.acme.test/api/orders", method: "GET", startedAtMs: 20, finishedAtMs: 180 },
        { url: "https://app.acme.test/heartbeat", method: "GET", startedAtMs: 50, isPollingHeartbeat: true },
      ],
    },
  },
  {
    id: "R15-F68",
    label: "R15-F68: Multi-Step Legacy Portal Form-RPA Studio",
    endpoint: "/api/v2/multi-step-legacy-portal-form-rpa-studio",
    alias: "/api/v2/r15-f68",
    defaultPayload: {
      idempotencyKey: "ui-f68-001",
      portalName: "StateInsurancePortal",
      portalUrl: "https://claims.legacy.gov.example/new",
      steps: [
        {
          stepIndex: 0,
          pageTitle: "Claimant Identity",
          fields: [
            { selector: "#full_name", label: "Full Name", semanticKey: "claimant.name", value: "Jane Doe", isPii: true },
          ],
        },
      ],
    },
  },
  {
    id: "R15-F69",
    label: "R15-F69: Cross-Site Idempotency & Duplicate-Submit Guard",
    endpoint: "/api/v2/cross-site-idempotency-duplicate-submit-guard",
    alias: "/api/v2/r15-f69",
    defaultPayload: {
      idempotencyKey: "ui-f69-001",
      targetOrigin: "https://pay.vendor.test",
      actionKind: "payment",
      actionPayload: { invoiceId: "INV-9001", amountCents: 49900 },
      confirmationPageText: "Payment confirmed #CONF-9001",
      confirmationOutcome: "confirmed",
    },
  },
  {
    id: "R15-F70",
    label: "R15-F70: MCP Browser-Actuation & QA Server v2",
    endpoint: "/api/v2/mcp-browser-actuation-qa-server-v2",
    alias: "/api/v2/r15-f70",
    defaultPayload: {
      idempotencyKey: "ui-f70-001",
      transportMode: "sse",
      toolName: "browser.extract",
      targetUrl: "https://docs.acme.test/pricing",
      allowedDomains: ["docs.acme.test"],
      argumentsPayload: { selector: "main" },
    },
  },
];

export function Batch14ControlPlanePage() {
  const [activeTab, setActiveTab] = useState<string>("R15-F66");
  const [apiKey, setApiKey] = useState<string>("");
  const [rows, setRows] = useState<Batch14Row[]>([]);
  const [payloadText, setPayloadText] = useState<string>(
    JSON.stringify(BATCH14_FEATURE_TABS[0].defaultPayload, null, 2),
  );
  const [statusMessage, setStatusMessage] = useState<string>("Ready");
  const [loading, setLoading] = useState<boolean>(false);

  const tab = BATCH14_FEATURE_TABS.find((t) => t.id === activeTab) ?? BATCH14_FEATURE_TABS[0];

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
      const json = (await res.json()) as { ok?: boolean; data?: Batch14Row[]; error?: string };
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
      const json = (await res.json()) as { ok?: boolean; data?: Batch14Row; error?: string };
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
        Advance Grok — Batch 14 Control Plane (R15-F66 to R15-F70)
      </h1>
      <p style={{ color: "#555", marginBottom: 16 }}>
        Geo-Pinned Egress · DOM/Network Idle Sync · Legacy Form-RPA · Duplicate-Submit Guard · MCP Server v2
      </p>

      <div style={{ marginBottom: 16, display: "flex", gap: 8, alignItems: "center" }}>
        <label htmlFor="batch14-api-key" style={{ fontWeight: 600 }}>
          Tenant API Key:
        </label>
        <input
          id="batch14-api-key"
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
        {BATCH14_FEATURE_TABS.map((item) => (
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
