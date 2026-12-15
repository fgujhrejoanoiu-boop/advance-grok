import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { MobileChannel, MobileUpdate } from "../shared/mobile-chat.ts";

const id = z.number().int().positive();
const text = z.string().trim().min(1).max(4096).refine((value) => !value.includes("\0"));
const phone = z.string().regex(/^[1-9][0-9]{6,14}$/u);
const telegram = z.object({
  update_id: z.number().int().nonnegative(),
  message: z.object({
    chat: z.object({ type: z.string(), id: z.number().int() }),
    from: z.object({ id, is_bot: z.boolean() }).optional(),
    text: text.optional(),
  }).optional(),
  callback_query: z.object({
    id: z.string().min(1).max(128),
    from: z.object({ id, is_bot: z.boolean() }),
    message: z.object({ chat: z.object({ type: z.string(), id: z.number().int() }) }).optional(),
    data: z.string().max(64).optional(),
  }).optional(),
});

const whatsapp = z.object({
  object: z.literal("whatsapp_business_account"),
  entry: z.array(z.object({
    changes: z.array(z.object({
      field: z.string(),
      value: z.object({
        messaging_product: z.literal("whatsapp"),
        metadata: z.object({ phone_number_id: z.string() }),
        messages: z.array(z.object({
          id: z.string().min(1).max(256),
          from: phone,
          type: z.string(),
          text: z.object({ body: text }).optional(),
          interactive: z.object({ button_reply: z.object({ id: z.string().max(256) }).optional() }).optional(),
        })).max(100).optional(),
      }),
    })),
  })),
});

export function sameSecret(actual: string | undefined, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return Boolean(actual && expected) && timingSafeEqual(digest(actual ?? ""), digest(expected));
}

export function verifyMobilePost(channel: MobileChannel, secret: string, signature: string | undefined, bytes: Buffer): boolean {
  if (channel === "telegram") return sameSecret(signature, secret);
  const hmac = createHmac("sha256", secret).update(bytes).digest("hex");
  return sameSecret(signature, "sha256=" + hmac);
}

function content(raw: string, button: boolean): MobileUpdate["content"] | null {
  const match = /^(allow|deny)[: ]([a-f0-9]{24})$/iu.exec(raw);
  if (match) return { decision: match[1]!.toLowerCase() === "allow" ? "allow" : "deny", ticket: match[2]!.toLowerCase() };
  return button ? null : { text: raw };
}

/** Invalid envelopes return null. Delivery receipts, media and group chats produce no commands. */
export function parseMobileUpdates(channel: MobileChannel, payload: unknown, phoneNumberId?: string): MobileUpdate[] | null {
  if (channel === "telegram") {
    const parsed = telegram.safeParse(payload);
    if (!parsed.success) return null;
    const { update_id, callback_query: query, message } = parsed.data;
    if (message && query) return null;
    const chat = query?.message?.chat ?? message?.chat;
    const from = query?.from ?? message?.from;
    if (!chat || chat.type !== "private" || !from || from.is_bot || chat.id !== from.id) return [];
    const raw = query?.data ?? message?.text;
    const value = raw && content(raw, Boolean(query));
    return value ? [{ id: String(update_id), sender: String(from.id), content: value, ...(query ? { callbackId: query.id } : {}) }] : [];
  }

  const parsed = whatsapp.safeParse(payload);
  if (!parsed.success) return null;
  const updates: MobileUpdate[] = [];
  for (const entry of parsed.data.entry) {
    for (const { field, value } of entry.changes) {
      if (field !== "messages" || value.metadata.phone_number_id !== phoneNumberId) continue;
      for (const message of value.messages ?? []) {
        if (message.type !== "text" && message.type !== "interactive") continue;
        const raw = message.type === "text" ? message.text?.body : message.interactive?.button_reply?.id;
        if (!raw && message.type === "text") return null;
        const item = raw && content(raw, message.type === "interactive");
        if (item) updates.push({ id: message.id, sender: message.from, content: item });
      }
    }
  }
  return updates;
}
