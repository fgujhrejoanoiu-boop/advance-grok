import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Batch11ControlPlanePage } from "./Batch11ControlPlanePage.tsx";

describe("Batch11ControlPlanePage (R15-F51 to R15-F55)", () => {
  it("renders control plane header and all 5 Batch 11 feature tabs", () => {
    const html = renderToStaticMarkup(createElement(Batch11ControlPlanePage));
    expect(html).toContain("Advance Grok Batch 11 Control Plane (R15-F51 to R15-F55)");
    expect(html).toContain("R15-F51: Robots Compliance Gate");
    expect(html).toContain("R15-F52: Encrypted Profile &amp; Cookie Vault");
    expect(html).toContain("R15-F53: Zod-Typed Extraction &amp; Pagination");
    expect(html).toContain("R15-F54: Shadow-DOM, Iframe &amp; Canvas Bridge");
    expect(html).toContain("R15-F55: Destructive-Click Guardrail");
  });

  it("renders tenant API key input and CRUD action controls", () => {
    const html = renderToStaticMarkup(createElement(Batch11ControlPlanePage));
    expect(html).toContain('id="batch11-api-key"');
    expect(html).toContain("Refresh");
    expect(html).toContain("Create R15-F51");
  });
});
