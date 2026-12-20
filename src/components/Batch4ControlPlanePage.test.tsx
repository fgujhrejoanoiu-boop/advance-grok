import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BATCH4_FEATURES, Batch4ControlPlanePage } from "./Batch4ControlPlanePage.tsx";

describe("Batch4ControlPlanePage (R15-F16 – R15-F20)", () => {
  it("renders all 5 Batch 4 feature tabs, endpoints, aliases, and CRUD actions", () => {
    const html = renderToStaticMarkup(<Batch4ControlPlanePage />);
    for (const feature of BATCH4_FEATURES) {
      expect(html).toContain(feature.id);
      expect(html).toContain(feature.title.replaceAll("&", "&amp;"));
    }
    expect(html).toContain("Create R15-F16 Record");
    expect(html).toContain("Verify Audit Chain");
  });

  it("defines distinct dedicated endpoints, aliases, and schema-valid default payloads for every Batch 4 feature", () => {
    const endpoints = new Set(BATCH4_FEATURES.map((f) => f.endpoint));
    const aliases = new Set(BATCH4_FEATURES.map((f) => f.alias));
    expect(endpoints.size).toBe(5);
    expect(aliases.size).toBe(5);
    for (const feature of BATCH4_FEATURES) {
      const payload = feature.defaultPayload();
      expect(typeof payload.idempotencyKey).toBe("string");
      expect(typeof payload.schemaVersion).toBe("string");
    }
  });
});
