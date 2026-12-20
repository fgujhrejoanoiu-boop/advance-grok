#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function verifyPrBody(body) {
  const errors = [];
  const text = String(body ?? "");
  if (!/##\s+Verification Evidence/i.test(text)) {
    errors.push("Missing required `## Verification Evidence` section in PR description.");
  }
  if (!/Part of #\d+/i.test(text)) {
    errors.push("Missing required `Part of #<issue>` reference in PR description.");
  }
  if (/(Closes|Fixes|Resolves)\s+#(1|6|7)\b/i.test(text)) {
    errors.push("Forbidden `Closes/Fixes/Resolves` on multi-feature master tracker issue (#1, #6, or #7).");
  }
  if (!/Layer 1/i.test(text) || !/Layer 2/i.test(text) || !/Layer 3/i.test(text) || !/Layer 4/i.test(text)) {
    errors.push("PR description must document all 4 production layers (Layer 1 through Layer 4).");
  }
  return { ok: errors.length === 0, errors };
}

export function verifyVitestJsonReport(report) {
  const errors = [];
  if (!report || typeof report !== "object") {
    return { ok: false, errors: ["Invalid JSON test report object."] };
  }
  const numTotalTests = Number(report.numTotalTests ?? 0);
  const numPassedTests = Number(report.numPassedTests ?? 0);
  const numFailedTests = Number(report.numFailedTests ?? 0);
  const numPendingTests = Number(report.numPendingTests ?? 0);
  const numTodoTests = Number(report.numTodoTests ?? 0);

  if (report.success !== true) {
    errors.push("Test report indicates overall run failure (success !== true).");
  }
  if (numTotalTests <= 0 || numPassedTests <= 0) {
    errors.push(`Expected >0 passing tests, got passed=${numPassedTests}, total=${numTotalTests}.`);
  }
  if (numFailedTests > 0) {
    errors.push(`Found ${numFailedTests} failed test(s).`);
  }
  if (numPendingTests > 0 || numTodoTests > 0) {
    errors.push(`Found skipped/pending/todo tests (pending=${numPendingTests}, todo=${numTodoTests}). Zero skipped tests allowed.`);
  }
  return {
    ok: errors.length === 0,
    errors,
    summary: { numTotalTests, numPassedTests, numFailedTests, numPendingTests, numTodoTests },
  };
}

function main(argv) {
  const args = argv.slice(2);
  let prBodyPath = null;
  let testReportPath = null;

  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--pr-body" && args[i + 1]) {
      prBodyPath = args[++i];
    } else if (args[i] === "--test-report" && args[i + 1]) {
      testReportPath = args[++i];
    }
  }

  if (!prBodyPath && !testReportPath) {
    console.error("Usage: node scripts/ci/verify-pr-evidence.mjs [--pr-body <file>] [--test-report <vitest-json>]");
    process.exit(1);
  }

  const allErrors = [];
  if (prBodyPath) {
    const content = readFileSync(prBodyPath, "utf8");
    const res = verifyPrBody(content);
    if (!res.ok) allErrors.push(...res.errors);
  }
  if (testReportPath) {
    const raw = readFileSync(testReportPath, "utf8");
    const parsed = JSON.parse(raw);
    const res = verifyVitestJsonReport(parsed);
    if (!res.ok) {
      allErrors.push(...res.errors);
    } else {
      console.log(
        `Test report verified: ${res.summary.numPassedTests}/${res.summary.numTotalTests} passed, 0 failed, 0 skipped.`,
      );
    }
  }

  if (allErrors.length > 0) {
    console.error("PR / Test Evidence verification FAILED:");
    for (const err of allErrors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log("PR / Test Evidence verification PASSED.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv);
}
