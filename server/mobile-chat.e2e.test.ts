import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import type { MobileChatSettings } from "../shared/mobile-chat.ts";

const sender = "12345678";
const phone = "12025550123";
const secret = randomBytes(24).toString("hex");

it("routes both mobile channels to an Auto room and delivers only its own live approval and reply to each sender", async () => {
  const fixture = await launchVerificationServer({
    FAKE_CLAUDE_PERMISSION_ASKS: JSON.stringify([{ tool_name: "Bash", input: { command: "echo fixture" } }]),
    FAKE_CLAUDE_REPLIES: JSON.stringify(["Report ready."]),
  }, undefined, undefined, undefined, undefined, { scripted: false, mobileChat: true });
  const log = join(fixture.info.dataDir, "mobile-sends.jsonl");
  const sent = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const api = async (path: string, method = "GET", body?: unknown) => {
    const res = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const value = await res.json() as any;
    expect(res.ok, JSON.stringify(value)).toBe(true);
    return value;
  };
  try {
    const bot = async (name: string) => {
      const { bot } = await runControlOmb(["new-bot", "--name", name, "--url", fixture.info.url]) as { bot: { id: string } };
      await api("/api/bots/" + bot.id, "PATCH", { approvalMode: "ask" });
      return bot.id;
    };
    const a = await bot("Mira");
    const b = await bot("Juniper");
    const room = async (name: string, fallbackBotId: string) => (await api("/api/groups", "POST", {
      name, memberIds: [a, b], setup: { bulletin: "", defaultResponder: { kind: "auto", fallbackBotId } },
    })).group;
    const first = await room("News", a);
    const second = await room("Reports", b);
    const settings: MobileChatSettings = await api("/api/mobile-chat/telegram", "PUT", {
      token: "123456:" + randomBytes(24).toString("hex"), secret,
      routes: [{ sender, roomId: first.id, approvals: true }, { sender: "999", roomId: first.id, approvals: true }],
    });
    expect(JSON.stringify(settings)).not.toContain(secret);
    const receiver = new URL(fixture.info.url);
    receiver.port = String(Number(receiver.port) + 1);
    const local = (callback: string) => new URL(new URL(callback).pathname, receiver);
    expect(settings.publicReceiver).toBe(true);
    expect(sent()).toHaveLength(0);
    const registered: MobileChatSettings = await api("/api/mobile-chat/telegram", "POST");
    expect(registered.connections.telegram?.registered).toBe(true);
    expect(sent()[0]?.url).toBe("https://hooks.example.org/hooks/mobile/telegram");
    await api("/api/mobile-chat/whatsapp", "PUT", {
      phoneNumberId: "123456789", token: randomBytes(24).toString("hex"), secret, verifyToken: secret,
      routes: [{ sender: "+" + phone, roomId: second.id, approvals: true }],
    });
    const wa = local(settings.callback.whatsapp);
    expect((await fetch(wa + "?hub.mode=subscribe&hub.verify_token=invalid&hub.challenge=1234")).status).toBe(403);
    const challenge = await fetch(wa + "?hub.mode=subscribe&hub.verify_token=" + secret + "&hub.challenge=1234");
    expect(await challenge.text()).toBe("1234");
    const telegram = async (update: unknown, key = secret) => fetch(local(settings.callback.telegram), {
      method: "POST", headers: { "x-telegram-bot-api-secret-token": key }, body: JSON.stringify(update),
    });
    const person = (id = sender) => ({ from: { id: Number(id), is_bot: false }, chat: { type: "private", id: Number(id) } });
    const ask = { update_id: 1, message: { ...person(), text: "Summarize the news." } };
    expect((await telegram(ask, "wrong")).status).toBe(401);
    expect((await telegram({ message: ask.message })).status).toBe(400);
    expect((await telegram(ask)).status).toBe(200);
    expect((await telegram(ask)).status).toBe(200);
    const messages = async (threadId: string) => (await api("/api/threads/" + threadId + "/messages?limit=100")).messages as { role: string; text?: string; card?: { answered?: string } }[];
    await expect.poll(() => sent().find((row) => row.reply_markup)?.chat_id, { timeout: 25_000 }).toBe(sender);
    const prompt = sent().find((row) => row.reply_markup);
    expect(prompt.text).toContain("Mira");
    const click = (id: string, update_id: number) => telegram({ update_id, callback_query: {
      id: "tap-" + update_id, from: person(id).from, message: { chat: person(id).chat }, data: prompt.reply_markup.inline_keyboard[0][0].callback_data,
    } });
    await click("999", 2);
    expect((await messages(first.threadId)).find((item) => item.card)?.card?.answered).toBeFalsy();
    await click(sender, 3);
    await expect.poll(() => sent().some((row) => row.chat_id === sender && row.text.includes("Report ready.")), { timeout: 20_000 }).toBe(true);
    await click(sender, 4);
    await expect.poll(() => sent().find((row) => row.callback_query_id === "tap-4")?.text).toContain("unavailable");
    expect(sent().find((row) => row.callback_query_id === "tap-3")?.text).toBe("Allowed once.");
    expect((await messages(first.threadId)).filter((line) => line.text === ask.message.text)).toHaveLength(1);
    const whatsapp = async (message: unknown, valid = true) => {
      const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages",
        value: { messaging_product: "whatsapp", metadata: { phone_number_id: "123456789" }, messages: [message] },
      }] }] });
      const signature = createHmac("sha256", valid ? secret : "wrong").update(body).digest("hex");
      return fetch(wa, { method: "POST", headers: { "x-hub-signature-256": "sha256=" + signature }, body });
    };
    const incoming = { id: "wamid.1", from: phone, type: "text", text: { body: "Make a report." } };
    expect((await whatsapp(incoming, false)).status).toBe(401);
    expect((await whatsapp(incoming)).status).toBe(200);
    await expect.poll(() => sent().find((row) => row.interactive)?.to, { timeout: 25_000 }).toBe(phone);
    const interactive = sent().find((row) => row.interactive).interactive;
    expect(interactive.body.text).toContain("Juniper");
    const deny = interactive.action.buttons[1].reply.id;
    await whatsapp({ id: "wamid.2", from: phone, type: "interactive", interactive: { button_reply: { id: deny } } });
    await expect.poll(() => sent().some((row) => row.to === phone && row.text?.body.includes("Report ready.")), { timeout: 20_000 }).toBe(true);
    expect(sent().some((row) => row.to === phone && row.text?.body === "Denied.")).toBe(true);
    expect(sent().filter((row) => row.chat_id && row.text.includes("Report ready."))).toHaveLength(1);
    expect((await messages(second.threadId)).filter((line) => line.text === incoming.text.body)).toHaveLength(1);
    await api("/api/mobile-chat/telegram", "DELETE");
    expect((await telegram(ask)).status).toBe(404);
  } finally {
    await fixture.close();
  }
}, 120_000);
