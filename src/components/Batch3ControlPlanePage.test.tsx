import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BATCH3_FEATURES, Batch3ControlPlanePage } from "./Batch3ControlPlanePage.tsx";

describe("Batch3ControlPlanePage (R15-F11 – R15-F15)", () => {
  it("renders all 5 Batch 3 feature tabs, endpoints, aliases, and CRUD actions", () => {
    const html = renderToStaticMarkup(<Batch3ControlPlanePage apiKey="agk_test_key" />);
    expect(html).toContain("Platform Telemetry &amp; Contract Control Plane (R15-F11 – R15-F15)");
    for (const feat of BATCH3_FEATURES) {
      expect(html).toContain(feat.id);
      expect(html).toContain(feat.title.replaceAll("&", "&amp;"));
    }
    expect(html).toContain("/api/v2/advance_grok/r07-telemetry-error-usage-metering-hook");
    expect(html).toContain("/api/v2/r15-f11");
    expect(html).toContain("Create R15-F11 Record");
  });

  it("defines distinct dedicated endpoints and aliases for every Batch 3 feature", () => {
    expect(BATCH3_FEATURES).toHaveLength(5);
    const endpoints = new Set(BATCH3_FEATURES.map((f) => f.endpoint));
    const aliases = new Set(BATCH3_FEATURES.map((f) => f.alias));
    expect(endpoints.size).toBe(5);
    expect(aliases.size).toBe(5);
    for (const feat of BATCH3_FEATURES) {
      const sample = feat.defaultPayload();
      expect(sample.schemaVersion).toBe("internal.core.v1");
      expect(typeof sample.idempotencyKey).toBe("string");
    }
  });
});
