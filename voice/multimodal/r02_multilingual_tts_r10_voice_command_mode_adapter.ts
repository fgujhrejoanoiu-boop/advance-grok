import type { DatabaseSync } from "node:sqlite";
import { GENESIS_CHECKSUM } from "../../server/prod/batch6-runtime.ts";
import type {
  AudioSessionRecord,
  AudioSessionRow,
  AudioSynthesisResult,
  CreateAudioSessionInput,
  F29Codec,
  F29Locale,
  F29Status,
} from "./r02_multilingual_tts_r10_voice_command_mode_schema.ts";

export interface InsertAudioSessionParams {
  id: string;
  tenantId: string;
  idempotencyKey: string;
  payloadHash: string;
  locale: F29Locale;
  codec: F29Codec;
  voiceProfile: string;
  ttfaMs: number;
  chunkCount: number;
  vadSpeechDetected: boolean;
  status: F29Status;
  payload: CreateAudioSessionInput;
  result: AudioSynthesisResult;
  prevChecksum: string;
  auditChecksum: string;
  degradedFallbackUsed: boolean;
  nowIso: string;
}

export interface ListByTenantOptions {
  tenantId: string;
  cursor?: string | null;
  limit?: number;
}

export interface ListByTenantResult {
  items: AudioSessionRecord[];
  nextCursor: string | null;
}

function mapRow(row: AudioSessionRow): AudioSessionRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    locale: row.locale as F29Locale,
    codec: row.codec as F29Codec,
    voiceProfile: row.voice_profile,
    ttfaMs: Number(row.ttfa_ms),
    chunkCount: Number(row.chunk_count),
    vadSpeechDetected: Number(row.vad_speech_detected) === 1,
    status: row.status as F29Status,
    version: Number(row.version),
    payload: JSON.parse(row.payload_json) as CreateAudioSessionInput,
    result: JSON.parse(row.result_json) as AudioSynthesisResult,
    prevChecksum: row.prev_checksum,
    auditChecksum: row.audit_checksum,
    degradedFallbackUsed: Number(row.degraded_fallback_used) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class VoiceMultimodalRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  public findByIdempotencyKey(tenantId: string, idempotencyKey: string): AudioSessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_audio_media_sessions_f29
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey) as AudioSessionRow | undefined;
    return row ? mapRow(row) : null;
  }

  public findById(tenantId: string, id: string): AudioSessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_audio_media_sessions_f29
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id) as AudioSessionRow | undefined;
    return row ? mapRow(row) : null;
  }

  public listByTenant(options: ListByTenantOptions): ListByTenantResult {
    const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 20)));
    const fetchLimit = limit + 1;
    const rows = options.cursor
      ? (this.db
          .prepare(
            `SELECT *
             FROM advance_grok_audio_media_sessions_f29
             WHERE tenant_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(
            options.tenantId,
            options.cursor.split("|")[0] ?? options.cursor,
            options.cursor.split("|")[0] ?? options.cursor,
            options.cursor.split("|")[1] ?? "",
            fetchLimit,
          ) as unknown as AudioSessionRow[])
      : (this.db
          .prepare(
            `SELECT *
             FROM advance_grok_audio_media_sessions_f29
             WHERE tenant_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
          )
          .all(options.tenantId, fetchLimit) as unknown as AudioSessionRow[]);

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const last = sliced.length > 0 ? sliced[sliced.length - 1] : undefined;
    const nextCursor = hasMore && last ? `${last.created_at}|${last.id}` : null;

    return {
      items: sliced.map(mapRow),
      nextCursor,
    };
  }

  public listAllForAudit(tenantId: string): AudioSessionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT *
         FROM advance_grok_audio_media_sessions_f29
         WHERE tenant_id = ?
         ORDER BY rowid ASC`,
      )
      .all(tenantId) as unknown as AudioSessionRow[];
    return rows.map(mapRow);
  }

  public getLatestChecksum(tenantId: string): string {
    const row = this.db
      .prepare(
        `SELECT audit_checksum
         FROM advance_grok_audio_media_sessions_f29
         WHERE tenant_id = ?
         ORDER BY rowid DESC
         LIMIT 1`,
      )
      .get(tenantId) as { audit_checksum: string } | undefined;
    return row?.audit_checksum ?? GENESIS_CHECKSUM;
  }

  public insert(params: InsertAudioSessionParams): AudioSessionRecord {
    this.db
      .prepare(
        `INSERT INTO advance_grok_audio_media_sessions_f29 (
          id,
          tenant_id,
          idempotency_key,
          payload_hash,
          locale,
          codec,
          voice_profile,
          ttfa_ms,
          chunk_count,
          vad_speech_detected,
          status,
          version,
          payload_json,
          result_json,
          prev_checksum,
          audit_checksum,
          degraded_fallback_used,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        params.id,
        params.tenantId,
        params.idempotencyKey,
        params.payloadHash,
        params.locale,
        params.codec,
        params.voiceProfile,
        params.ttfaMs,
        params.chunkCount,
        params.vadSpeechDetected ? 1 : 0,
        params.status,
        JSON.stringify(params.payload),
        JSON.stringify(params.result),
        params.prevChecksum,
        params.auditChecksum,
        params.degradedFallbackUsed ? 1 : 0,
        params.nowIso,
        params.nowIso,
      );

    const inserted = this.findById(params.tenantId, params.id);
    if (!inserted) {
      throw new Error(`Failed to reload inserted audio session ${params.id}`);
    }
    return inserted;
  }

  public updateWithOptimisticLock(
    tenantId: string,
    id: string,
    expectedVersion: number,
    nextStatus: F29Status,
    nowIso: string,
  ): { ok: true; record: AudioSessionRecord } | { ok: false; reason: "not_found" | "conflict"; currentVersion?: number } {
    const existing = this.findById(tenantId, id);
    if (!existing) {
      return { ok: false, reason: "not_found" };
    }
    const result = this.db
      .prepare(
        `UPDATE advance_grok_audio_media_sessions_f29
         SET status = ?, version = version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND version = ?`,
      )
      .run(nextStatus, nowIso, tenantId, id, expectedVersion);

    if (Number(result.changes) === 0) {
      const latest = this.findById(tenantId, id);
      return { ok: false, reason: "conflict", currentVersion: latest?.version ?? existing.version };
    }

    const updated = this.findById(tenantId, id);
    if (!updated) {
      return { ok: false, reason: "not_found" };
    }
    return { ok: true, record: updated };
  }

  public deleteById(tenantId: string, id: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM advance_grok_audio_media_sessions_f29
         WHERE tenant_id = ? AND id = ?`,
      )
      .run(tenantId, id);
    return Number(result.changes) > 0;
  }
}
