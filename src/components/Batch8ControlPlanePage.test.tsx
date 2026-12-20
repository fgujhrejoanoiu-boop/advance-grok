import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Batch8ControlPlanePage } from "./Batch8ControlPlanePage.tsx";

describe("Batch8ControlPlanePage (R15-F36 to R15-F40)", () => {
  it("renders control plane header and all 5 Batch 8 feature tabs", () => {
    const html = renderToStaticMarkup(createElement(Batch8ControlPlanePage));
    expect(html).toContain("Advance Grok Batch 8 Control Plane (R15-F36 to R15-F40)");
    expect(html).toContain("R15-F36: Multi-Region Geo-Replication");
    expect(html).toContain("R15-F37: Cross-Org Federation &amp; Marketplace");
    expect(html).toContain("R15-F38: Standalone Web App (L1 SaaS)");
    expect(html).toContain("R15-F39: Standalone Desktop App (Tauri 2)");
    expect(html).toContain("R15-F40: Final Platform Integration (P3)");
  });

  it("renders tenant API key input and CRUD action controls", () => {
    const html = renderToStaticMarkup(createElement(Batch8ControlPlanePage));
    expect(html).toContain('id="batch8-api-key"');
    expect(html).toContain("Refresh");
    expect(html).toContain("Create R15-F36");
  });
});
