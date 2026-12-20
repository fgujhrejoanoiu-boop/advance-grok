import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Batch12ControlPlanePage } from "./Batch12ControlPlanePage.tsx";

describe("Batch12ControlPlanePage (R15-F56 to R15-F60)", () => {
  it("renders control plane header and all 5 Batch 12 feature tabs", () => {
    const html = renderToStaticMarkup(createElement(Batch12ControlPlanePage));
    expect(html).toContain("Advance Grok Batch 12 Control Plane (R15-F56 to R15-F60)");
    expect(html).toContain("R15-F56: Cross-Browser Visual QA Matrix");
    expect(html).toContain("R15-F57: Speculative Prefetch &amp; Sub-300ms CDP Loop");
    expect(html).toContain("R15-F58: Hardware-Delegated 2FA/TOTP/Passkey Broker");
    expect(html).toContain("R15-F59: Sovereign Local-VLM Browser Appliance");
    expect(html).toContain("R15-F60: Stateful Suspend-to-S3 Checkpoints");
  });

  it("renders tenant API key input and CRUD action controls", () => {
    const html = renderToStaticMarkup(createElement(Batch12ControlPlanePage));
    expect(html).toContain('id="batch12-api-key"');
    expect(html).toContain("Refresh");
    expect(html).toContain("Create R15-F56");
  });
});
