import { useCallback, useState } from "react";

interface FeatureTab {
  id: string;
  label: string;
  endpoint: string;
  alias: string;
  defaultPayload: Record<string, unknown>;
}

interface Batch11Row {
  id: string;
  status: string;
  version: number;
  createdAt?: string;
}

const FEATURE_TABS: readonly FeatureTab[] = [
  {
    id: "R15-F51",
    label: "R15-F51: Robots Compliance Gate",
    endpoint: "/api/v2/advance_grok/anti-bot-respecting-robots-compliance-gate",
    alias: "/api/v2/r15-f51",
    defaultPayload: {
      idempotencyKey: `ui-f51-${Date.now()}`,
      targetDomain: "portal.acme.test",
      targetPath: "/catalog/items",
      authorizedDomains: ["portal.acme.test"],
      robotsTxt: "User-agent: *\nDisallow: /admin\nCrawl-delay: 1\n",
      requestedRps: 2,
      tosAutomatedAccessAllowed: true,
    },
  },
  {
    id: "R15-F52",
    label: "R15-F52: Encrypted Profile & Cookie Vault",
    endpoint: "/api/v2/advance_grok/encrypted-persistent-profile-cookie-vault",
    alias: "/api/v2/r15-f52",
    defaultPayload: {
      idempotencyKey: `ui-f52-${Date.now()}`,
      profileKey: "erp-finance-bot",
      kmsKeyId: "kms-tenant-01",
      cookies: [{ name: "sid", value: "demo-session-token", domain: "erp.acme.test", expiresAt: "2027-01-01T00:00:00Z" }],
    },
  },
  {
    id: "R15-F53",
    label: "R15-F53: Zod-Typed Extraction & Pagination",
    endpoint: "/api/v2/advance_grok/zod-typed-extraction-auto-pagination",
    alias: "/api/v2/r15-f53",
    defaultPayload: {
      idempotencyKey: `ui-f53-${Date.now()}`,
      extractionKey: "invoices-list",
      requiredFields: ["invoiceId", "amount"],
      maxItems: 50,
      pages: [{ pageNumber: 1, items: [{ invoiceId: "INV-100", amount: 250 }] }],
    },
  },
  {
    id: "R15-F54",
    label: "R15-F54: Shadow-DOM, Iframe & Canvas Bridge",
    endpoint: "/api/v2/advance_grok/shadow-dom-iframe-canvas-pdf-bridge",
    alias: "/api/v2/r15-f54",
    defaultPayload: {
      idempotencyKey: `ui-f54-${Date.now()}`,
      erpOrigin: "https://erp.acme.test",
      mode: "read",
      frames: [{ frameId: "f1", origin: "https://erp.acme.test", shadowDepth: 2, resolved: true }],
    },
  },
  {
    id: "R15-F55",
    label: "R15-F55: Destructive-Click Guardrail",
    endpoint: "/api/v2/advance_grok/pre-action-destructive-click-guardrail",
    alias: "/api/v2/r15-f55",
    defaultPayload: {
      idempotencyKey: `ui-f55-${Date.now()}`,
      targetUrl: "https://erp.acme.test/billing/pay",
      ctaLabel: "Pay Invoice Now",
      actionType: "click",
    },
  },
];

export function Batch11ControlPlanePage() {
  const [activeTab, setActiveTab] = useState<string>("R15-F51");
  const [apiKey, setApiKey] = useState<string>("");
  const [rows, setRows] = useState<Batch11Row[]>([]);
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
      const body = (await res.json()) as { ok?: boolean; data?: Batch11Row[]; error?: string };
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
      const body = (await res.json()) as { ok?: boolean; data?: Batch11Row; error?: string };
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
          Advance Grok Batch 11 Control Plane (R15-F51 to R15-F55)
        </h1>
        <p className="text-sm text-neutral-500">
          Robots compliance gate, encrypted persistent profile vault, Zod-typed extraction,
          shadow-DOM/iframe/canvas bridge, and pre-action destructive-click guardrail.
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
        <label htmlFor="batch11-api-key" className="text-sm font-medium">
          Tenant API Key
        </label>
        <input
          id="batch11-api-key"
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
