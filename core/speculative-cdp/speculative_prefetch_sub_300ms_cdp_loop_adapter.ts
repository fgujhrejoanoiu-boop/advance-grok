import {
  computeMedian,
  F57_SLA_MEDIAN_MS,
  type CreateSpeculativeCdpLoopInput,
  type SpeculativeCdpExecutionResult,
  type SpeculativeCdpStepResult,
} from "./speculative_prefetch_sub_300ms_cdp_loop_schema.ts";

export interface SpeculativeCdpExecutorAdapter {
  executeBatch(input: CreateSpeculativeCdpLoopInput): Promise<SpeculativeCdpExecutionResult>;
}

const DEFAULT_KIND_LATENCY_MS: Readonly<Record<string, number>> = {
  click: 42,
  type: 58,
  hover: 24,
  scroll: 18,
  wait_selector: 65,
  prefetch_route: 35,
  snapshot: 48,
};

function defaultLatencyForKind(kind: string, index: number): number {
  const base = DEFAULT_KIND_LATENCY_MS[kind] ?? 40;
  return base + (index % 5) * 4;
}

export class LocalSpeculativeCdpAdapter implements SpeculativeCdpExecutorAdapter {
  async executeBatch(input: CreateSpeculativeCdpLoopInput): Promise<SpeculativeCdpExecutionResult> {
    const abortOnMismatch = input.abortOnMismatch !== false;
    const batchExpectedHash = input.expectedDomHash;
    const batchObservedHash = input.observedDomHash ?? input.expectedDomHash;
    const prefetchedCount = input.prefetchUrls ? input.prefetchUrls.length : 0;

    const stepResults: SpeculativeCdpStepResult[] = [];
    const latencies: number[] = [];
    let mismatchStepId: string | null = null;
    let mismatchIndex = -1;

    // Early batch-level speculative DOM fingerprint check before running pipelined tail
    if (abortOnMismatch && batchObservedHash !== batchExpectedHash) {
      for (let i = 0; i < input.steps.length; i += 1) {
        const step = input.steps[i];
        if (!step) continue;
        const stepExpected = step.expectedDomHash ?? batchExpectedHash;
        const stepObserved = step.observedDomHash ?? batchObservedHash;
        const latencyMs =
          step.estimatedLatencyMs !== undefined
            ? step.estimatedLatencyMs
            : defaultLatencyForKind(step.kind, i);
        if (i === 0) {
          mismatchStepId = step.stepId;
          mismatchIndex = 0;
          latencies.push(latencyMs);
          stepResults.push({
            stepId: step.stepId,
            kind: step.kind,
            target: step.target,
            outcome: "rolled_back",
            latencyMs,
            expectedDomHash: stepExpected,
            observedDomHash: stepObserved,
            domMatched: false,
          });
        } else {
          stepResults.push({
            stepId: step.stepId,
            kind: step.kind,
            target: step.target,
            outcome: "aborted_speculative",
            latencyMs: 0,
            expectedDomHash: stepExpected,
            observedDomHash: stepObserved,
            domMatched: stepObserved === stepExpected,
          });
        }
      }

      const medianStepMs = computeMedian(latencies);
      return {
        sessionId: input.sessionId,
        batchSize: input.steps.length,
        executedCount: 0,
        rolledBackCount: mismatchIndex === 0 ? 1 : 0,
        abortedCount: Math.max(0, input.steps.length - 1),
        prefetchedCount,
        expectedDomHash: batchExpectedHash,
        observedDomHash: batchObservedHash,
        domMismatchRolledBack: true,
        mismatchStepId,
        medianStepMs,
        medianSlaMet: medianStepMs < F57_SLA_MEDIAN_MS,
        status: "rolled_back",
        degradedFallbackUsed: true,
        steps: stepResults,
      };
    }

    // Pipeline steps sequentially with per-step speculative DOM fingerprint verification
    for (let i = 0; i < input.steps.length; i += 1) {
      const step = input.steps[i];
      if (!step) continue;
      const stepExpected = step.expectedDomHash ?? batchExpectedHash;
      const stepObserved = step.observedDomHash ?? batchObservedHash;
      const latencyMs =
        step.estimatedLatencyMs !== undefined
          ? step.estimatedLatencyMs
          : defaultLatencyForKind(step.kind, i);
      const domMatched = stepObserved === stepExpected;

      if (mismatchIndex >= 0) {
        stepResults.push({
          stepId: step.stepId,
          kind: step.kind,
          target: step.target,
          outcome: "aborted_speculative",
          latencyMs: 0,
          expectedDomHash: stepExpected,
          observedDomHash: stepObserved,
          domMatched,
        });
        continue;
      }

      latencies.push(latencyMs);

      if (abortOnMismatch && !domMatched) {
        mismatchIndex = i;
        mismatchStepId = step.stepId;
        // Atomic LIFO rollback of previously executed speculative steps
        for (let j = stepResults.length - 1; j >= 0; j -= 1) {
          const prior = stepResults[j];
          if (prior) {
            prior.outcome = "rolled_back";
          }
        }
        stepResults.push({
          stepId: step.stepId,
          kind: step.kind,
          target: step.target,
          outcome: "rolled_back",
          latencyMs,
          expectedDomHash: stepExpected,
          observedDomHash: stepObserved,
          domMatched: false,
        });
        continue;
      }

      stepResults.push({
        stepId: step.stepId,
        kind: step.kind,
        target: step.target,
        outcome: "executed",
        latencyMs,
        expectedDomHash: stepExpected,
        observedDomHash: stepObserved,
        domMatched,
      });
    }

    const domMismatchRolledBack = mismatchIndex >= 0;
    const executedCount = stepResults.filter((s) => s.outcome === "executed").length;
    const rolledBackCount = stepResults.filter((s) => s.outcome === "rolled_back").length;
    const abortedCount = stepResults.filter((s) => s.outcome === "aborted_speculative").length;
    const medianStepMs = computeMedian(latencies);
    const medianSlaMet = medianStepMs < F57_SLA_MEDIAN_MS;

    let status: SpeculativeCdpExecutionResult["status"] = "completed";
    let degradedFallbackUsed = false;
    if (domMismatchRolledBack) {
      status = "rolled_back";
      degradedFallbackUsed = true;
    } else if (!medianSlaMet) {
      status = "degraded";
      degradedFallbackUsed = true;
    }

    return {
      sessionId: input.sessionId,
      batchSize: input.steps.length,
      executedCount,
      rolledBackCount,
      abortedCount,
      prefetchedCount,
      expectedDomHash: batchExpectedHash,
      observedDomHash: batchObservedHash,
      domMismatchRolledBack,
      mismatchStepId,
      medianStepMs,
      medianSlaMet,
      status,
      degradedFallbackUsed,
      steps: stepResults,
    };
  }
}
