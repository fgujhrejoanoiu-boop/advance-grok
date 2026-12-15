import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { MobileAccount } from "../connector/src/mobile-chat.ts";
import { mobileChannels, type MobileChannel, type MobileRoute } from "../shared/mobile-chat.ts";
import { writeFileAtomic } from "./atomic.ts";
import { decryptBrowserState, encryptBrowserState } from "./browser-sites.ts";

const route = z.strictObject({
  sender: z.string().trim().min(1).max(24),
  roomId: z.string().min(1).max(128),
  approvals: z.boolean().default(false),
});
const credential = z.string().trim().min(1).max(4096).regex(/^\S+$/u);
const form = z.strictObject({
  token: credential.optional(),
  secret: credential.optional(),
  verifyToken: credential.optional(),
  phoneNumberId: z.string().regex(/^[1-9]\d{3,24}$/u).optional(),
  routes: z.array(route).min(1).max(32),
});
const saved = form.extend({
  channel: z.enum(mobileChannels),
  token: credential,
  secret: credential,
  revision: z.string(),
  sessionId: z.string().nullable(),
  registeredAt: z.string().optional(),
});
const snapshot = z.object({ accounts: z.array(saved).max(2), receipts: z.array(z.string()) });
export type MobileBinding = MobileAccount & {
  revision: string;
  sessionId: string | null;
  routes: MobileRoute[];
  registeredAt?: string;
};

export function mobileBinding(channel: MobileChannel, input: unknown, sessionId: string | null, prior?: MobileBinding): MobileBinding | null {
  const result = form.safeParse(input);
  if (!result.success) return null;
  const data = result.data;
  const routes = data.routes.map((entry) => ({
    ...entry, sender: channel === "whatsapp" ? entry.sender.replace(/^\+/u, "") : entry.sender,
  }));
  const sender = channel === "whatsapp" ? /^[1-9]\d{6,14}$/u : /^[1-9]\d{0,15}$/u;
  if (routes.some((r) => !sender.test(r.sender) || !Number.isSafeInteger(Number(r.sender))) ||
      new Set(routes.map((r) => r.sender)).size !== routes.length) return null;
  const base = { revision: randomUUID(), sessionId, routes };
  const token = data.token ?? prior?.token;
  if (!token) return null;
  if (channel === "telegram") {
    const secret = data.secret ?? (prior?.token === token ? prior.secret : randomBytes(32).toString("hex"));
    if (data.verifyToken || data.phoneNumberId || !/^[1-9]\d{3,18}:[\w-]{20,128}$/u.test(token) || !/^[\w-]{16,256}$/u.test(secret)) return null;
    const registeredAt = prior?.token === token && prior.secret === secret ? prior.registeredAt : undefined;
    return { ...base, channel, token, secret, registeredAt };
  }
  const secret = data.secret ?? prior?.secret;
  const verifyToken = data.verifyToken ?? prior?.verifyToken;
  const phoneNumberId = data.phoneNumberId ?? prior?.phoneNumberId;
  if (!secret || secret.length < 16 || !verifyToken || verifyToken.length < 16 || !phoneNumberId || token.length < 16) return null;
  return { ...base, channel, token, secret, verifyToken, phoneNumberId };
}

export function receiptKey(account: MobileBinding, id: string): string {
  const identity = account.channel === "telegram" ? account.token.split(":")[0] : account.phoneNumberId;
  return createHash("sha256").update(JSON.stringify([account.channel, identity, id])).digest("hex");
}

export function createMobileChatStore(dataDir: string) {
  const keyPath = join(dataDir, "mobile-chat-key");
  const file = join(dataDir, "mobile-chat.json.enc");
  let state: { accounts: MobileBinding[]; receipts: string[] } | undefined;
  function key() {
    if (!existsSync(keyPath) && !existsSync(file)) {
      mkdirSync(dataDir, { recursive: true });
      writeFileAtomic(keyPath, randomBytes(32).toString("hex"), { mode: 0o600 });
    }
    const value = readFileSync(keyPath, "utf8");
    if (!/^[0-9a-f]{64}$/u.test(value)) throw new Error("The mobile chat key is unavailable.");
    return value;
  }
  function read() {
    state ??= existsSync(file) ? snapshot.parse(JSON.parse(decryptBrowserState(readFileSync(file), key()))) : { accounts: [], receipts: [] };
    return state;
  }
  function save(next: ReturnType<typeof read>) {
    writeFileAtomic(file, encryptBrowserState(JSON.stringify(next), key()), { mode: 0o600 });
    state = next;
  }
  return {
    current: (channel: MobileChannel) => read().accounts.find((item) => item.channel === channel),
    replace(channel: MobileChannel, binding?: MobileBinding) {
      const accounts = read().accounts.filter((account) => account.channel !== channel);
      if (binding) accounts.push(binding);
      save({ ...read(), accounts });
    },
    seen: (receipt: string) => read().receipts.includes(receipt),
    remember(receipt: string) {
      save({ ...read(), receipts: [...read().receipts.slice(-2047), receipt] });
    },
  };
}
export type MobileChatStore = ReturnType<typeof createMobileChatStore>;
