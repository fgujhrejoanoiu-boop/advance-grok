import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Batch7ControlPlanePage } from "./Batch7ControlPlanePage.tsx";

describe("Batch7ControlPlanePage (R15-F31 to R15-F35)", () => {
  it("renders control plane header and all 5 Batch 7 feature tabs", () => {
    const html = renderToStaticMarkup(createElement(Batch7ControlPlanePage));
    expect(html).toContain("Advance Grok Batch 7 Control Plane (R15-F31 to R15-F35)");
    expect(html).toContain("R15-F31: Air-Gapped Sovereign Bundle");
    expect(html).toContain("R15-F32: Sandboxed Plugin Runtime");
    expect(html).toContain("R15-F33: Full i18n, RTL &amp; Compliance");
    expect(html).toContain("R15-F34: Offline-First PWA &amp; Push");
    expect(html).toContain("R15-F35: Autonomous Domain Agent v2");
  });

  it("renders tenant API key input and CRUD action controls", () => {
    const html = renderToStaticMarkup(createElement(Batch7ControlPlanePage));
    expect(html).toContain('id="batch7-api-key"');
    expect(html).toContain("Refresh");
    expect(html).toContain("Create R15-F31");
  });
});
