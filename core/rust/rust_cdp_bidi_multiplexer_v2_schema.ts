import { z } from "zod";
import { SCHEMA_VERSION } from "../../server/prod/batch1-runtime.ts";

export const F01_FEATURE_ID = "R15-F01";
export const F01_EVENT_TYPE = "com.kestrel.r15.rust_cdp_bidi_multiplexer_v2.v1";
export const F01_API_BASE = "/api/v2/advance_grok/rust-cdp-bidi-multiplexer-v2";
export const F01_ALIAS_BASE = "/api/v2/r15-f01";

const BLOCKED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "0.0.0.0",
  "169.254.169.254",
  "metadata.google.internal",
]);

export function isSafeTargetUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    if (BLOCKED_HOSTS.has(host)) return false;
    if (/^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const DagNodeSchema = z.object({
  id: z.string().min(1).max(64),
  command: z.enum(["navigate", "click", "type", "evaluate", "screenshot", "wait_idle"]),
  targetUrl: z
    .string()
    .url()
    .refine((u) => isSafeTargetUrl(u), { message: "Blocked SSRF or private target URL." })
    .optional(),
  selector: z.string().min(1).max(512).optional(),
  timeoutMs: z.number().int().min(100).max(30_000).default(5000),
});

export const DagEdgeSchema = z.object({
  from: z.string().min(1).max(64),
  to: z.string().min(1).max(64),
});

export const CreateMultiplexerJobSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  idempotencyKey: z.string().min(4).max(128),
  protocol: z.enum(["cdp", "bidi", "hybrid"]).default("hybrid"),
  nodes: z.array(DagNodeSchema).min(1).max(64),
  edges: z.array(DagEdgeSchema).max(128).default([]),
  simulatePoolDegraded: z.boolean().optional(),
});

export const UpdateMultiplexerJobSchema = z.object({
  expectedVersion: z.number().int().positive(),
  status: z.enum(["compiled", "running", "completed", "cancelled", "degraded_fallback"]),
  notes: z.string().max(500).optional(),
});

export type CreateMultiplexerJobInput = z.infer<typeof CreateMultiplexerJobSchema>;
export type UpdateMultiplexerJobInput = z.infer<typeof UpdateMultiplexerJobSchema>;
