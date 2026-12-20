import { describe, expect, it } from "vitest";
import { verifyPrBody, verifyVitestJsonReport } from "./verify-pr-evidence.mjs";

describe("verify-pr-evidence", () => {
  it("accepts a compliant PR body with all 4 layers and Part of #6", () => {
    const body = `
## Summary
Batch 1 implementation. Part of #6 (R15-F01..R15-F05).
## 4-Layer Production Checklist
- Layer 1: SQLite migration + live repo
- Layer 2: Real crypto + circuit breaker + rate limiter
- Layer 3: Fail-closed tenant auth + dedicated Zod routes
- Layer 4: Mounted interactive UI + regression tests
## Verification Evidence
All gates green.
`;
    const result = verifyPrBody(body);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("rejects PR bodies that close master tracker #6 or skip layers", () => {
    const result = verifyPrBody("Closes #6\n## Summary\nQuick prototype");
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThanOrEqual(3);
  });

  it("accepts clean Vitest JSON report and rejects skipped or failed tests", () => {
    expect(
      verifyVitestJsonReport({
        success: true,
        numTotalTests: 24,
        numPassedTests: 24,
        numFailedTests: 0,
        numPendingTests: 0,
        numTodoTests: 0,
      }).ok,
    ).toBe(true);

    const skipped = verifyVitestJsonReport({
      success: true,
      numTotalTests: 24,
      numPassedTests: 23,
      numFailedTests: 0,
      numPendingTests: 1,
      numTodoTests: 0,
    });
    expect(skipped.ok).toBe(false);
    expect(skipped.errors[0]).toContain("Zero skipped tests");
  });
});
