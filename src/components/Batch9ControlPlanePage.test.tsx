import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Batch9ControlPlanePage } from "./Batch9ControlPlanePage.tsx";

describe("Batch9ControlPlanePage (R15-F41 to R15-F45)", () => {
  it("renders control plane header and all 5 Batch 9 feature tabs", () => {
    const html = renderToStaticMarkup(createElement(Batch9ControlPlanePage));
    expect(html).toContain("Advance Grok Batch 9 Control Plane (R15-F41 to R15-F45)");
    expect(html).toContain("R15-F41: AXTree-First + VLM Fallback");
    expect(html).toContain("R15-F42: Action-Graph Cached Replay");
    expect(html).toContain("R15-F43: Self-Healing Selector Repair");
    expect(html).toContain("R15-F44: Firecracker Micro-VM Pool");
    expect(html).toContain("R15-F45: Zero-Exposure Blind-Fill Vault");
  });

  it("renders tenant API key input and CRUD action controls", () => {
    const html = renderToStaticMarkup(createElement(Batch9ControlPlanePage));
    expect(html).toContain('id="batch9-api-key"');
    expect(html).toContain("Refresh");
    expect(html).toContain("Create R15-F41");
  });
});
