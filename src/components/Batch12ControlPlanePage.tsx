import { useCallback, useState } from "react";

interface FeatureTab {
  id: string;
  label: string;
  endpoint: string;
  alias: string;
  defaultPayload: Record<string, unknown>;
}

interface Batch12Row {
  id: string;
  status: string;
  version: number;
  createdAt?: string;
}

const FEATURE_TABS: readonly FeatureTab[] = [
  {
    id: "R15-F56",
    label: "R15-F56: Cross-Browser Visual QA Matrix",
    endpoint: "/api/v2/advance_grok/cross-browser-visual-qa-matrix",
    alias: "/api/v2/r15-f56",
    defaultPayload: {
      idempotencyKey: `ui-f56-${Date.now()}`,
      targetUrl: "https://staging.acme.test/checkout",
      containerImageDigest: "sha256:playwright-fonts-locked-1",
      engines: [
        { engine: "chromium", ephemeralRunnerId: "cr-1", durationMs: 12000, ssimScore: 0.99, layoutShiftCls: 0.01, fontBundleDigest: "sha256:fonts-v1" },
        { engine: "webkit", ephemeralRunnerId: "wk-1", durationMs: 16000, ssimScore: 0.98, layoutShiftCls: 0.02, fontBundleDigest: "sha256:fonts-v1" },
        { engine: "firefox", ephemeralRunnerId: "ff-1", durationMs: 14500, ssimScore: 0.99, layoutShiftCls: 0.01, fontBundleDigest: "sha256:fonts-v1" },
      ],
    },
  },
  {
    id: "R15-F57",
    label: "R15-F57: Speculative Prefetch & Sub-300ms CDP Loop",
    endpoint: "/api/v2/advance_grok/speculative-prefetch-sub-300ms-cdp-loop",
    alias: "/api/v2/r15-f57",
    defaultPayload: {
      idempotencyKey: `ui-f57-${Date.now()}`,
      sessionId: "sess-cdp-ui",
      expectedDomHash: "a".repeat(64),
      observedDomHash: "a".repeat(64),
      actions: [
        { actionId: "a1", kind: "click", selector: "#next", durationMs: 110 },
        { actionId: "a2", kind: "fill", selector: "#q", durationMs: 140 },
      ],
    },
  },
  {
    id: "R15-F58",
    label: "R15-F58: Hardware-Delegated 2FA/TOTP/Passkey Broker",
    endpoint: "/api/v2/advance_grok/hardware-delegated-2fa-totp-passkey-broker",
    alias: "/api/v2/r15-f58",
    defaultPayload: {
      idempotencyKey: `ui-f58-${Date.now()}`,
      accountRef: "erp-admin@acme.test",
      mfaMethod: "totp",
      totpSeedBase32: "JBSWY3DPEHPK3PXP",
    },
  },
  {
    id: "R15-F59",
    label: "R15-F59: Sovereign Local-VLM Browser Appliance",
    endpoint: "/api/v2/advance_grok/sovereign-local-vlm-browser-appliance",
    alias: "/api/v2/r15-f59",
    defaultPayload: {
      idempotencyKey: `ui-f59-${Date.now()}`,
      applianceId: "bank-enclave-01",
      inferenceEndpoint: "http://127.0.0.1:11434/v1",
      availableVramGb: 48,
      webArenaScore: 0.86,
      ociImageDigest: "sha256:firecracker-qwenvl-1",
    },
  },
  {
    id: "R15-F60",
    label: "R15-F60: Stateful Suspend-to-S3 Checkpoints",
    endpoint: "/api/v2/advance_grok/stateful-suspend-to-s3-browser-checkpoints",
    alias: "/api/v2/r15-f60",
    defaultPayload: {
      idempotencyKey: `ui-f60-${Date.now()}`,
      vmId: "fc-vm-01",
      memoryStatePayload: "{\"tabs\":2,\"scrollY\":420}",
      wakeLatencyMs: 680,
      authExpiresAt: "2027-01-01T00:00:00Z",
    },
  },
];

export function Batch12ControlPlanePage() {
  const [activeTab, setActiveTab] = useState<string>("R15-F56");
  const [apiKey, setApiKey] = useState<string>("");
  const [rows, setRows] = useState<Batch12Row[]>([]);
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
      const body = (await res.json()) as { ok?: boolean; data?: Batch12Row[]; error?: string };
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
      const body = (await res.json()) as { ok?: boolean; data?: Batch12Row; error?: string };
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
          Advance Grok Batch 12 Control Plane (R15-F56 to R15-F60)
        </h1>
        <p className="text-sm text-neutral-500">
          Cross-browser visual QA matrix, speculative sub-300ms CDP loop, hardware-delegated MFA
          broker, sovereign local-VLM appliance, and stateful suspend-to-S3 checkpoints.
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
        <label htmlFor="batch12-api-key" className="text-sm font-medium">
          Tenant API Key
        </label>
        <input
          id="batch12-api-key"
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
