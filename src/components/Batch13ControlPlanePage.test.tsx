import { describe, expect, it } from "vitest";
import { BATCH13_FEATURE_TABS, Batch13ControlPlanePage } from "./Batch13ControlPlanePage.tsx";

describe("Batch13ControlPlanePage", () => {
  it("exports Batch13ControlPlanePage component", () => {
    expect(typeof Batch13ControlPlanePage).toBe("function");
  });

  it("exposes all 5 Batch 13 feature tabs (R15-F61 to R15-F65) with roadmap aliases", () => {
    expect(BATCH13_FEATURE_TABS.map((t) => t.id)).toEqual([
      "R15-F61",
      "R15-F62",
      "R15-F63",
      "R15-F64",
      "R15-F65",
    ]);
    expect(BATCH13_FEATURE_TABS.map((t) => t.alias)).toEqual([
      "/api/v2/r15-f61",
      "/api/v2/r15-f62",
      "/api/v2/r15-f63",
      "/api/v2/r15-f64",
      "/api/v2/r15-f65",
    ]);
  });
});
