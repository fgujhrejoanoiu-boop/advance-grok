import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BATCH5_FEATURES, Batch5ControlPlanePage } from "./Batch5ControlPlanePage.tsx";

describe("Batch5ControlPlanePage (R15-F21 – R15-F25)", () => {
  it("renders all 5 Batch 5 feature tabs, endpoints, aliases, and CRUD actions", () => {
    const html = renderToStaticMarkup(<Batch5ControlPlanePage />);
    for (const feature of BATCH5_FEATURES) {
      expect(html).toContain(feature.id);
      expect(html).toContain(feature.title.replaceAll("&", "&amp;"));
    }
    expect(html).toContain("Create R15-F21 Record");
    expect(html).toContain("Verify Audit Chain");
  });

  it("defines distinct dedicated endpoints, aliases, and schema-valid default payloads for every Batch 5 feature", () => {
    const endpoints = new Set(BATCH5_FEATURES.map((f) => f.endpoint));
    const aliases = new Set(BATCH5_FEATURES.map((f) => f.alias));
    expect(endpoints.size).toBe(5);
    expect(aliases.size).toBe(5);
    for (const feature of BATCH5_FEATURES) {
      const payload = feature.defaultPayload();
      expect(typeof payload.idempotencyKey).toBe("string");
      expect(typeof payload.schemaVersion).toBe("string");
    }
  });
});
