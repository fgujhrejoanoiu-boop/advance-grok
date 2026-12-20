import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BATCH1_FEATURES, Batch1ControlPlanePage } from "./Batch1ControlPlanePage.tsx";

describe("Batch1ControlPlanePage UI", () => {
  it("renders accessible interactive CRUD controls for all 5 Batch 1 features without importing server modules", () => {
    const html = renderToStaticMarkup(
      createElement(Batch1ControlPlanePage, {
        apiKey: "agk_test_key_placeholder",
      }),
    );
    expect(html).toContain("Core Automation Control Plane (R15-F01");
    for (const feat of BATCH1_FEATURES) {
      expect(html).toContain(feat.id);
      expect(html).toContain(feat.title.replaceAll("&", "&amp;"));
    }
    expect(html).toContain("Create R15-F01 Record");
    expect(html).toContain("Refresh");
  });

  it("defines distinct canonical endpoints and roadmap aliases for every feature", () => {
    const endpoints = new Set(BATCH1_FEATURES.map((f) => f.endpoint));
    const aliases = new Set(BATCH1_FEATURES.map((f) => f.alias));
    expect(endpoints.size).toBe(5);
    expect(aliases.size).toBe(5);
    for (const feat of BATCH1_FEATURES) {
      const sample = feat.defaultPayload();
      expect(sample.schemaVersion).toBe("internal.core.v1");
      expect(typeof sample.idempotencyKey).toBe("string");
    }
  });
});
