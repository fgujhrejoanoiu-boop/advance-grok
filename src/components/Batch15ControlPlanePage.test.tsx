import { describe, expect, it } from "vitest";
import { BATCH15_FEATURE_TABS, Batch15ControlPlanePage } from "./Batch15ControlPlanePage.tsx";

describe("Batch15ControlPlanePage", () => {
  it("exports Batch15ControlPlanePage component", () => {
    expect(typeof Batch15ControlPlanePage).toBe("function");
  });

  it("exposes all 5 Batch 15 feature tabs (R15-F71 to R15-F75) with roadmap aliases", () => {
    expect(BATCH15_FEATURE_TABS.map((t) => t.id)).toEqual([
      "R15-F71",
      "R15-F72",
      "R15-F73",
      "R15-F74",
      "R15-F75",
    ]);
    expect(BATCH15_FEATURE_TABS.map((t) => t.alias)).toEqual([
      "/api/v2/r15-f71",
      "/api/v2/r15-f72",
      "/api/v2/r15-f73",
      "/api/v2/r15-f74",
      "/api/v2/r15-f75",
    ]);
  });
});
