import { describe, expect, it } from "vitest";
import { BATCH16_FEATURE_TABS, Batch16ControlPlanePage } from "./Batch16ControlPlanePage.tsx";

describe("Batch16ControlPlanePage", () => {
  it("exports Batch16ControlPlanePage component", () => {
    expect(typeof Batch16ControlPlanePage).toBe("function");
  });

  it("exposes all 5 Batch 16 feature tabs (R15-F76 to R15-F80) with roadmap aliases", () => {
    expect(BATCH16_FEATURE_TABS.map((t) => t.id)).toEqual([
      "R15-F76",
      "R15-F77",
      "R15-F78",
      "R15-F79",
      "R15-F80",
    ]);
    expect(BATCH16_FEATURE_TABS.map((t) => t.alias)).toEqual([
      "/api/v2/r15-f76",
      "/api/v2/r15-f77",
      "/api/v2/r15-f78",
      "/api/v2/r15-f79",
      "/api/v2/r15-f80",
    ]);
  });
});
