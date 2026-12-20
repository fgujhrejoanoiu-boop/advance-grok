import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Batch6ControlPlanePage } from "./Batch6ControlPlanePage.tsx";

describe("Batch6ControlPlanePage (R15-F26 to R15-F30)", () => {
  it("renders control plane header and all 5 Batch 6 feature tabs", () => {
    const html = renderToStaticMarkup(createElement(Batch6ControlPlanePage));
    expect(html).toContain("Advance Grok Batch 6 Control Plane (R15-F26 to R15-F30)");
    expect(html).toContain("R15-F26: R25 Branded Email Edge");
    expect(html).toContain("R15-F27: SSO, SCIM &amp; Audit Log");
    expect(html).toContain("R15-F28: R42 LightRAG Multi-Hop");
    expect(html).toContain("R15-F29: R02 TTS &amp; R10 Voice");
    expect(html).toContain("R15-F30: R34 Neural OCR &amp; R43 Ingest");
  });

  it("renders tenant API key input and CRUD action controls", () => {
    const html = renderToStaticMarkup(createElement(Batch6ControlPlanePage));
    expect(html).toContain('id="batch6-api-key"');
    expect(html).toContain("Refresh");
    expect(html).toContain("Create R15-F26");
  });
});
