import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseMobileUpdates, verifyMobilePost } from "../channels/mobile-chat.ts";
import { createMobileConnector, messageParts, type MobileReply } from "../connector/src/mobile-chat.ts";
import { createMobileChat } from "./host/mobile-chat.ts";
import { createMobileChatStore, mobileBinding, receiptKey } from "./mobile-chat-store.ts";
import type { RequestAuth } from "./request-auth.ts";
import type { SessionRecord } from "./sessions.ts";
import type { GroupRecord, Message, Store } from "./store.ts";
import { excludedWorkspaceAuthPath } from "./workspace-backup-policy.ts";

const secret = randomBytes(24).toString("hex");
const token = "123456:" + randomBytes(24).toString("hex");
const ticket = randomBytes(12).toString("hex");
const phone = "12025550123";
const contact = { sender: "42", roomId: "news" };
const telegram = { token, routes: [contact] };
const whatsapp = { token: secret, secret, verifyToken: secret, phoneNumberId: "123456789", routes: [{ ...contact, sender: "+" + phone }] };

function temp() {
  const dir = mkdtempSync(join(tmpdir(), "mobile-chat-"));
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

it("authenticates the untouched bytes on WhatsApp and requires Telegram’s exact secret", () => {
  const body = Buffer.from('{ "entry": [] }');
  const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
  expect(verifyMobilePost("whatsapp", secret, signature, body)).toBe(true);
  expect(verifyMobilePost("whatsapp", secret, signature, Buffer.from('{"entry":[]}'))).toBe(false);
  expect(verifyMobilePost("telegram", secret, secret, body)).toBe(true);
  expect(verifyMobilePost("telegram", secret, undefined, body)).toBe(false);
  expect(verifyMobilePost("telegram", secret, secret + "0", body)).toBe(false);
});

it("accepts only a Telegram user's own private chat and exact button responses", () => {
  const chat = { id: 42, type: "private" };
  const from = { id: 42, is_bot: false };
  const parse = (message: unknown) => parseMobileUpdates("telegram", { update_id: 10, message });
  expect(parse({ chat, from, text: "  Hi  " })).toEqual([{ id: "10", sender: "42", content: { text: "Hi" } }]);
  expect(parse({ chat, from, text: "Deny " + ticket })?.[0]?.content).toEqual({ decision: "deny", ticket });
  expect(parse({ chat, from: { ...from, id: 43 }, text: "Hi" })).toEqual([]);
  expect(parse({ chat, from: { ...from, is_bot: true }, text: "Hi" })).toEqual([]);
  expect(parse({ chat: { ...chat, type: "group" }, from, text: "Hi" })).toEqual([]);
  expect(parse({ chat, from, text: "x".repeat(4097) })).toBeNull();
  const tap = (data: string) => parseMobileUpdates("telegram", { update_id: 9, callback_query: { id: "tap", message: { chat }, from, data } });
  expect(tap("allow:" + ticket)).toEqual([{ id: "9", sender: "42", callbackId: "tap", content: { decision: "allow", ticket } }]);
  expect(tap("allow:bad")).toEqual([]);
  expect(tap("arbitrary instruction")).toEqual([]);
});

it("parses batched WhatsApp texts and replies and ignores receipts, media, and other business numbers", () => {
  const row = { from: phone, id: "a", type: "text", text: { body: "Brief me" } };
  const value = (messages: unknown[], number = whatsapp.phoneNumberId) => ({ field: "messages", value: {
    messaging_product: "whatsapp", metadata: { phone_number_id: number }, messages,
  } });
  const parse = (changes: unknown[]) => parseMobileUpdates("whatsapp", { object: "whatsapp_business_account", entry: [{ changes }] }, whatsapp.phoneNumberId);
  const button = { from: phone, id: "b", type: "interactive", interactive: { button_reply: { id: "deny:" + ticket } } };
  expect(parse([value([row], "654321"), value([]), value([row, { ...row, type: "image" }, button])])).toEqual([
    { id: "a", sender: phone, content: { text: "Brief me" } }, { id: "b", sender: phone, content: { decision: "deny", ticket } },
  ]);
  expect(parse([value([{ ...row, text: undefined }])])).toBeNull();
  expect(parse([value([{ ...row, from: "not-a-number" }])])).toBeNull();
});

it("enforces one room per normalized sender, write-only credentials and rotation when the bot changes", () => {
  const first = mobileBinding("telegram", telegram, null)!;
  expect(first.routes[0]?.approvals).toBe(false);
  expect(mobileBinding("telegram", { routes: [contact] }, null, first)?.secret).toBe(first.secret);
  expect(mobileBinding("telegram", { ...telegram, token: "123457:" + secret }, null, first)?.secret).not.toBe(first.secret);
  expect(mobileBinding("telegram", { ...telegram, routes: [{ ...contact, sender: "-1" }] }, null)).toBeNull();
  expect(mobileBinding("whatsapp", { ...whatsapp, routes: [...whatsapp.routes, { sender: phone, roomId: "other" }] }, null)).toBeNull();
  expect(mobileBinding("whatsapp", whatsapp, null)?.routes[0]?.sender).toBe(phone);
  expect(mobileBinding("whatsapp", { ...whatsapp, verifyToken: "short" }, null)).toBeNull();
});

it("encrypts settings, keeps them out of workspace backups and remembers deliveries after reopening", () => {
  const dir = temp();
  const store = createMobileChatStore(dir);
  const saved = mobileBinding("telegram", telegram, null)!;
  store.replace("telegram", saved);
  const key = receiptKey(saved, "123");
  store.remember(key);
  const reopened = createMobileChatStore(dir);
  expect(reopened.current("telegram")).toEqual(saved);
  expect(reopened.seen(key)).toBe(true);
  expect(reopened.seen(receiptKey(mobileBinding("whatsapp", whatsapp, null)!, "123"))).toBe(false);
  for (const file of ["mobile-chat-key", "mobile-chat.json.enc"]) {
    expect(excludedWorkspaceAuthPath(file)).toBe(true);
    expect(excludedWorkspaceAuthPath(file + ".1.ab2.tmp")).toBe(true);
    if (process.platform !== "win32") expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(dir, file), "utf8")).not.toContain(token);
  }
});

it("forwards plain text and interactive buttons over the chosen provider and confirms Telegram taps", async () => {
  const calls: { url: string; body: unknown; header: string | null }[] = [];
  const provider = createMobileConnector(async (url, init) => {
    expect(init?.redirect).toBe("error");
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), header: new Headers(init?.headers).get("authorization") });
    return Response.json({ ok: true, messages: [{ id: "sent" }] });
  });
  const bot = mobileBinding("telegram", telegram, null)!;
  const business = mobileBinding("whatsapp", whatsapp, null)!;
  await provider.register(bot, "https://example.org/hooks/mobile/telegram");
  await provider.send(bot, "42", { text: "Run?", ticket });
  await provider.send(bot, "42", { text: "Denied.", callbackId: "tap" });
  await provider.send(business, phone, { text: "Run?", ticket });
  await provider.send(business, phone, { text: "Result" });
  expect(calls[0]).toMatchObject({ url: "https://api.telegram.org/bot" + token + "/setWebhook", body: { secret_token: bot.secret } });
  expect(calls[1]?.body).toMatchObject({ chat_id: "42", reply_markup: { inline_keyboard: [[{ callback_data: "allow:" + ticket }, { callback_data: "deny:" + ticket }]] } });
  expect(calls[2]?.body).toEqual({ callback_query_id: "tap", text: "Denied." });
  expect(calls[3]).toMatchObject({ url: "https://graph.facebook.com/v23.0/123456789/messages", header: "Bearer " + secret,
    body: { to: phone, interactive: { action: { buttons: [{ reply: { id: "allow:" + ticket } }, { reply: { id: "deny:" + ticket } }] } } } });
  expect(calls[4]?.body).toMatchObject({ to: phone, text: { body: "Result", preview_url: false } });
  await expect(provider.register(bot, "http://example.org")).rejects.toThrow("HTTPS");
});

it("splits long replies without breaking emoji and hides credentials on transport errors", async () => {
  const long = "x".repeat(3999) + "😃".repeat(2200);
  const chunks = messageParts(long);
  expect(chunks.join("")).toBe(long);
  expect(chunks.every((part) => part.length <= 4000 && part === Buffer.from(part).toString("utf8"))).toBe(true);
  const provider = createMobileConnector(async (url) => { throw new Error(String(url)); });
  await expect(provider.send(mobileBinding("telegram", telegram, null)!, "42", { text: "hi" }))
    .rejects.toThrow(/^The messaging provider did not confirm delivery\.$/u);
});

const auth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

function harness() {
  let finish!: () => void;
  const pending = new Promise<void>((done) => { finish = done; });
  const group = { id: "news", threadId: "thread", name: "News", memberIds: ["a"],
    setupCompletedAt: 1, defaultResponder: { kind: "auto", fallbackBotId: "a" } } as GroupRecord;
  const sender = { botId: "a", name: "Mira" };
  const card = { id: "prompt", role: "bot", kind: "options", from: sender,
    card: { title: "Run?", requestType: "permission", requestId: "req", tool: "Bash" } } as Message;
  const store = {
    groups: [group],
    group: (id: string) => group.id === id ? group : undefined,
    bot: () => ({ id: "a", name: "Mira" }),
    messagesFor: () => [card],
  } as unknown as Store;
  const sent: MobileReply[] = [];
  const visible = vi.fn(() => true);
  const enabled = vi.fn(() => true);
  const decide = vi.fn(async () => true);
  const start = vi.fn();
  let now = 1;
  const register = vi.fn(async () => {});
  const record = vi.fn<() => SessionRecord | null>(() => null);
  const bridge = createMobileChat({
    store, dataDir: temp(), claim: () => () => {}, sessions: { record },
    local: () => true, enabled, visible, previous: () => undefined, decide,
    receiver: () => ({ available: true, baseUrl: "https://example.org" }),
    start: (_actor, room, text, _id, observe) => {
      start(room.id, text);
      observe(card);
      return pending;
    },
    connector: { register, send: async (_binding, _sender, reply) => { sent.push(reply); } },
    now: () => now,
  });
  const send = (id: string, sender = "42") => bridge.receive(bridge.current("telegram")!, { id, sender, content: { text: "Hello" } });
  return { bridge, card, group, sent, start, visible, enabled, decide, record, register, send, finish, expire: () => { now += 900_000; } };
}

it("exposes only eligible Auto rooms to admins and registers a saved bot only on request", async () => {
  const { bridge, group, visible, register } = harness();
  expect(bridge.admin(auth)).toBe(true);
  expect(bridge.admin({ ...auth, trust: "service" })).toBe(false);
  expect(bridge.admin({ ...auth, companionDevice: "phone" })).toBe(false);
  expect(bridge.admin({ ...auth, scopes: ["client"] })).toBe(false);
  expect(bridge.save(auth, "telegram", { ...telegram, routes: [{ ...contact, roomId: "missing" }] })).toBe(false);
  visible.mockReturnValue(false);
  expect(bridge.save(auth, "telegram", telegram)).toBe(false);
  visible.mockReturnValue(true);
  expect(bridge.settings(auth).rooms).toEqual([{ name: "News", id: "news" }]);
  expect(bridge.save(auth, "telegram", telegram)).toBe(true);
  expect(register).not.toHaveBeenCalled();
  const saved = bridge.current("telegram");
  expect(await bridge.register()).toBe(true);
  expect(bridge.settings(auth).connections.telegram?.registered).toBe(true);
  expect(register).toHaveBeenCalledWith(saved, "https://example.org/hooks/mobile/telegram");
  group.defaultResponder = { kind: "mentions" };
  expect(bridge.settings(auth).rooms).toEqual([]);
  expect(bridge.settings(auth).connections.telegram?.active).toBe(false);
  expect(bridge.save(auth, "telegram", telegram)).toBe(false);
});

it("ignores strangers, fails closed after permission loss and rechecks access for queued messages", async () => {
  const { bridge, enabled, visible, send, sent, start, finish } = harness();
  bridge.save(auth, "telegram", telegram);
  await send("1", "99");
  visible.mockReturnValue(false);
  await send("2");
  visible.mockReturnValue(true);
  enabled.mockReturnValue(false);
  await send("3");
  enabled.mockReturnValue(true);
  expect(start).not.toHaveBeenCalled();
  await send("4");
  await send("4");
  await send("5");
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]?.ticket).toBeUndefined();
  expect(start).toHaveBeenCalledWith("news", "Hello");
  bridge.disconnect("telegram");
  finish();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(start).toHaveBeenCalledTimes(1);
  expect(sent).toHaveLength(1);
});

it.each(["expired", "reconfigured", "answered"] as const)("refuses a previously issued ticket when %s", async (cause) => {
  const { bridge, send, sent, card, decide, expire, finish } = harness();
  const routes = [{ ...contact, approvals: true }];
  bridge.save(auth, "telegram", { ...telegram, routes });
  await send("1");
  await expect.poll(() => sent[0]?.ticket).toMatch(/^[a-f0-9]{24}$/u);
  if (cause === "expired") expire();
  if (cause === "reconfigured") bridge.save(auth, "telegram", { routes });
  if (cause === "answered") card.card!.dismissed = true;
  await bridge.receive(bridge.current("telegram")!, { id: "2", sender: "42", content: { decision: "allow", ticket: sent[0]!.ticket! } });
  await expect.poll(() => sent.at(-1)?.text).toContain("unavailable");
  expect(decide).not.toHaveBeenCalled();
  finish();
});

it("keeps local-computer decisions on screen even when approvals are enabled", async () => {
  const { bridge, card, send, sent, finish } = harness();
  card.card!.approvalScope = "local-computer";
  bridge.save(auth, "telegram", { ...telegram, routes: [{ ...contact, approvals: true }] });
  await send("1");
  await expect.poll(() => sent[0]?.text).toContain("in Advance Grok");
  expect(sent[0]?.ticket).toBeUndefined();
  finish();
});

it("disables a remotely configured connection when the admin session ends", async () => {
  const { bridge, send, start, record } = harness();
  const session = { id: "admin", scopes: ["admin", "client"] } as SessionRecord;
  record.mockReturnValue(session);
  const remote: RequestAuth = { kind: "session", via: "cookie", session, scopes: session.scopes };
  expect(bridge.save(remote, "telegram", telegram)).toBe(true);
  expect(bridge.settings(remote).connections.telegram?.active).toBe(true);
  record.mockReturnValue(null);
  expect(bridge.settings(auth).connections.telegram?.active).toBe(false);
  await send("1");
  expect(start).not.toHaveBeenCalled();
});

it("allows a decision through a full queue and leaves excess messages available for retry", async () => {
  const { bridge, send, sent, decide, finish } = harness();
  bridge.save(auth, "telegram", { ...telegram, routes: [{ ...contact, approvals: true }] });
  for (let i = 0; i < 64; i++) await send(String(i));
  await expect(send("65")).rejects.toThrow("busy");
  await expect(send("65")).rejects.toThrow("busy");
  await bridge.receive(bridge.current("telegram")!, { id: "66", sender: "42", content: { decision: "deny", ticket: sent[0]!.ticket! } });
  expect(decide).toHaveBeenCalledOnce();
  bridge.disconnect("telegram");
  finish();
});
