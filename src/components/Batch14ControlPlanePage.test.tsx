import { describe, expect, it } from "vitest";
import { BATCH14_FEATURE_TABS, Batch14ControlPlanePage } from "./Batch14ControlPlanePage.tsx";

describe("Batch14ControlPlanePage", () => {
  it("exports Batch14ControlPlanePage component", () => {
    expect(typeof Batch14ControlPlanePage).toBe("function");
  });

  it("exposes all 5 Batch 14 feature tabs (R15-F66 to R15-F70) with roadmap aliases", () => {
    expect(BATCH14_FEATURE_TABS.map((t) => t.id)).toEqual([
      "R15-F66",
      "R15-F67",
      "R15-F68",
      "R15-F69",
      "R15-F70",
    ]);
    expect(BATCH14_FEATURE_TABS.map((t) => t.alias)).toEqual([
      "/api/v2/r15-f66",
      "/api/v2/r15-f67",
      "/api/v2/r15-f68",
      "/api/v2/r15-f69",
      "/api/v2/r15-f70",
    ]);
  });
});
