import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BATCH2_FEATURES, Batch2ControlPlanePage } from "./Batch2ControlPlanePage.tsx";

describe("Batch2ControlPlanePage (R15-F06 – R15-F10)", () => {
  it("renders all 5 Batch 2 feature tabs, endpoints, aliases, audit verify, and CRUD actions", () => {
    const html = renderToStaticMarkup(<Batch2ControlPlanePage apiKey="agk_demo_key" />);
    expect(html).toContain("Fleet &amp; Security Control Plane (R15-F06 – R15-F10)");
    for (const feature of BATCH2_FEATURES) {
      expect(html).toContain(feature.id);
      expect(html).toContain(feature.title.replaceAll("&", "&amp;"));
    }
    expect(html).toContain("Create R15-F06 Record");
    expect(html).toContain("Verify Audit Chain");
    expect(html).toContain("Refresh");
  });

  it("defines distinct dedicated endpoints, aliases, and schema-valid default payloads for every Batch 2 feature", () => {
    expect(BATCH2_FEATURES).toHaveLength(5);
    const endpoints = new Set(BATCH2_FEATURES.map((f) => f.endpoint));
    const aliases = new Set(BATCH2_FEATURES.map((f) => f.alias));
    expect(endpoints.size).toBe(5);
    expect(aliases.size).toBe(5);
    for (const feature of BATCH2_FEATURES) {
      const payload = feature.defaultPayload();
      expect(typeof payload.idempotencyKey).toBe("string");
      expect(typeof payload.schemaVersion).toBe("string");
    }
  });
});
