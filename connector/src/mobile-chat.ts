import type { MobileChannel } from "../../shared/mobile-chat.ts";

export interface MobileAccount {
  channel: MobileChannel;
  token: string;
  secret: string;
  phoneNumberId?: string;
  verifyToken?: string;
}

export interface MobileReply {
  text: string;
  ticket?: string;
  callbackId?: string;
}

export function messageParts(text: string): string[] {
  const parts: string[] = [];
  let part = "";
  for (const character of text) {
    if (part.length + character.length > 4000) {
      parts.push(part);
      part = "";
    }
    part += character;
  }
  if (part.trim()) parts.push(part);
  return parts;
}

export function createMobileConnector(request: typeof fetch = fetch) {
  async function post(account: MobileAccount, method: "sendMessage" | "answerCallbackQuery" | "setWebhook", body: unknown) {
    const telegram = account.channel === "telegram";
    const url = telegram
      ? "https://api.telegram.org/bot" + account.token + "/" + method
      : "https://graph.facebook.com/v23.0/" + account.phoneNumberId + "/messages";
    try {
      const response = await request(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(!telegram ? { authorization: "Bearer " + account.token } : {}) },
        body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(10_000),
      });
      const result = await response.json() as { ok?: boolean; messages?: Array<{ id?: string }> };
      if (response.ok && (telegram ? result.ok === true : Boolean(result.messages?.[0]?.id))) return;
    } catch {
      // A Telegram transport exception can include the entire URL and its bot token.
    }
    throw new Error("The messaging provider did not confirm delivery.");
  }

  async function send(account: MobileAccount, sender: string, reply: MobileReply) {
    if (reply.callbackId && account.channel === "telegram") {
      await post(account, "answerCallbackQuery", { callback_query_id: reply.callbackId, text: reply.text.slice(0, 180) });
      return;
    }
    const buttons = reply.ticket ? [
      { title: "Allow once", id: "allow:" + reply.ticket },
      { title: "Deny", id: "deny:" + reply.ticket },
    ] : null;
    for (const text of messageParts(reply.text)) {
      if (account.channel === "telegram") {
        await post(account, "sendMessage", {
          chat_id: sender, text, link_preview_options: { is_disabled: true },
          ...(buttons ? { reply_markup: { inline_keyboard: [buttons.map((b) => ({ text: b.title, callback_data: b.id }))] } } : {}),
        });
      } else {
        await post(account, "sendMessage", {
          messaging_product: "whatsapp", recipient_type: "individual", to: sender,
          ...(buttons ? {
            type: "interactive", interactive: { type: "button", body: { text }, action: { buttons: buttons.map((reply) => ({ type: "reply", reply })) } },
          } : { type: "text", text: { body: text, preview_url: false } }),
        });
      }
    }
  }

  async function register(account: MobileAccount, callback: string) {
    if (account.channel !== "telegram" || new URL(callback).protocol !== "https:") throw new Error("A public HTTPS receiver is required.");
    await post(account, "setWebhook", { url: callback, secret_token: account.secret, allowed_updates: ["message", "callback_query"] });
  }

  return { send, register };
}

export type MobileConnector = ReturnType<typeof createMobileConnector>;
