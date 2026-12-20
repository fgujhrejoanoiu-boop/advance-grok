import { useCallback, useState } from "react";

interface Batch6TabConfig {
  id: "f26" | "f27" | "f28" | "f29" | "f30";
  featureId: string;
  label: string;
  endpoint: string;
  samplePayload: Record<string, unknown>;
}

const BATCH6_TABS: readonly Batch6TabConfig[] = [
  {
    id: "f26",
    featureId: "R15-F26",
    label: "R25 Branded Email Edge",
    endpoint: "/api/v2/advance_grok/r25-branded-email-edge-inbound-reply-pipe",
    samplePayload: {
      idempotencyKey: "ui-f26-001",
      fromAddress: "ops@advance-grok.local",
      toAddress: "customer@example.com",
      subject: "Branded Dispatch",
      bodyText: "Signed via RSA-2048 DKIM + MTA-STS.",
    },
  },
  {
    id: "f27",
    featureId: "R15-F27",
    label: "SSO, SCIM & Audit Log",
    endpoint: "/api/v2/advance_grok/sso-saml-oidc-scim-immutable-audit-log",
    samplePayload: {
      idempotencyKey: "ui-f27-001",
      protocol: "scim2",
      idpIssuer: "https://idp.example.com",
      externalGroupId: "grp-engineering",
      targetResource: "workspace:prod",
      members: [{ userId: "u-1", email: "eng@example.com", role: "editor" }],
    },
  },
  {
    id: "f28",
    featureId: "R15-F28",
    label: "R42 LightRAG Multi-Hop",
    endpoint: "/api/v2/advance_grok/r42-lightrag-multi-hop-context-enrichment",
    samplePayload: {
      idempotencyKey: "ui-f28-001",
      namespace: "default",
      entityName: "KestrelRouter",
      entityType: "service",
      summary: "Core multi-hop routing service for tenant workflows.",
      edges: [{ targetEntityName: "AuthzedReBAC", relationType: "enforces", weight: 1.0 }],
    },
  },
  {
    id: "f29",
    featureId: "R15-F29",
    label: "R02 TTS & R10 Voice",
    endpoint: "/api/v2/advance_grok/r02-multilingual-tts-r10-voice-command-mode",
    samplePayload: {
      idempotencyKey: "ui-f29-001",
      locale: "en-US",
      codec: "opus_24khz",
      voiceProfile: "kestrel-neural-v2",
      text: "Hello from Advance Grok streaming voice mode.",
    },
  },
  {
    id: "f30",
    featureId: "R15-F30",
    label: "R34 Neural OCR & R43 Ingest",
    endpoint: "/api/v2/advance_grok/r34-neural-ocr-r43-attachment-ingestion",
    samplePayload: {
      idempotencyKey: "ui-f30-001",
      filename: "invoice-q4.pdf",
      mimeType: "application/pdf",
      pages: [{ pageNumber: 1, rawText: "Item | Qty | Total\nPro | 2 | 198", qualityScore: 0.94, hasTables: true }],
    },
  },
];

export function Batch6ControlPlanePage() {
  const [activeTab, setActiveTab] = useState<Batch6TabConfig["id"]>("f26");
  const [apiKey, setApiKey] = useState("");
  const [records, setRecords] = useState<Array<Record<string, unknown>>>([]);
  const [statusMessage, setStatusMessage] = useState("Ready");
  const [busy, setBusy] = useState(false);

  const currentTab = BATCH6_TABS.find((t) => t.id === activeTab) ?? BATCH6_TABS[0];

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
      const body = (await res.json()) as { ok?: boolean; data?: Array<Record<string, unknown>>; error?: string };
      if (!res.ok) {
        setStatusMessage(`Error ${res.status}: ${body.error ?? "Request failed"}`);
        return;
      }
      setRecords(Array.isArray(body.data) ? body.data : []);
      setStatusMessage(`Loaded ${Array.isArray(body.data) ? body.data.length : 0} ${currentTab.featureId} records`);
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
      const body = (await res.json()) as { ok?: boolean; data?: Record<string, unknown>; error?: string };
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
      data-testid="batch6-control-plane"
      className="flex h-full w-full flex-col gap-4 overflow-auto p-6 text-sm"
    >
      <header className="flex flex-col gap-1 border-b pb-3">
        <h1 className="text-lg font-semibold">
          Advance Grok Batch 6 Control Plane (R15-F26 to R15-F30)
        </h1>
        <p className="text-xs opacity-75">
          Branded Email Edge, Enterprise SSO/SCIM, LightRAG Multi-Hop, Multilingual Voice/TTS, and Neural OCR.
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs font-medium" htmlFor="batch6-api-key">
          Tenant API Key
        </label>
        <input
          id="batch6-api-key"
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

      <nav className="flex flex-wrap gap-2" aria-label="Batch 6 Feature Tabs">
        {BATCH6_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => {
              setActiveTab(tab.id);
              setRecords([]);
              setStatusMessage(`Switched to ${tab.featureId}`);
            }}
            className="rounded border px-3 py-1 text-xs"
            data-active={tab.id === activeTab ? "true" : "false"}
          >
            {tab.featureId}: {tab.label}
          </button>
        ))}
      </nav>

      <div role="status" className="text-xs opacity-80">
        {statusMessage}
      </div>

      <ul className="flex flex-col gap-2">
        {records.map((rec) => {
          const id = String(rec.id ?? "");
          return (
            <li key={id} className="flex items-center justify-between rounded border p-2 text-xs">
              <span>
                {id} — {String(rec.status ?? "ok")} (v{String(rec.version ?? 1)})
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleDelete(id)}
                className="rounded border px-2 py-0.5 text-xs"
              >
                Delete
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
