import { parseMobileUpdates, sameSecret, verifyMobilePost } from "../../channels/mobile-chat.ts";
import { mobileChannels, type MobileChannel } from "../../shared/mobile-chat.ts";
import type { MobileChat } from "../host/mobile-chat.ts";
import { header, json as publicJson, MOBILE_HOOK_PATHS, readRawBytes, type IngressDoor } from "../webhook-ingress.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function createMobileChatRoutes(bridge: MobileChat): RouteHandler {
  return async ({ req, res, method, path, auth, json, readBody }) => {
    const match = /^\/api\/mobile-chat(?:\/(telegram|whatsapp))?$/u.exec(path);
    if (!match) return PASS;
    if (!bridge.admin(auth) || !bridge.enabled()) return json(res, 403, { error: "Mobile chat requires admin access and remote access." });
    const channel = match[1] as MobileChannel | undefined;
    const body = method === "PUT" || method === "POST" ? await readBody(req) : undefined;
    try {
      if (method === "PUT" && channel) {
        if (!bridge.save(auth, channel, body)) return json(res, 400, { error: "Check the connection details and select an Auto room for each sender." });
      } else if (method === "POST" && channel === "telegram") {
        if (!await bridge.register()) return json(res, 409, { error: "Save the connection and configure a public HTTPS webhook address first." });
      } else if (method === "DELETE" && channel) {
        bridge.disconnect(channel);
      } else if (method !== "GET" || channel) {
        return json(res, 405, { error: "Unsupported mobile chat operation." });
      }
      return json(res, 200, bridge.settings(auth));
    } catch {
      return json(res, 503, { error: "Could not update mobile chat. Check the connection and try again." });
    }
  };
}

export function mobileChatDoor(bridge: MobileChat, next: IngressDoor): IngressDoor {
  return async (req, res, url) => {
    const channel = mobileChannels.find((item) => url.pathname === MOBILE_HOOK_PATHS[item]);
    if (!channel) return next(req, res, url);
    const fail = (status: number) => { publicJson(res, status, { error: "Mobile webhook unavailable." }); return true; };
    let release: (() => void) | undefined;
    try {
      if (!bridge.enabled()) return fail(404);
      const account = bridge.current(channel);
      if (!account) return fail(404);
      if (req.method === "GET" && channel === "whatsapp") {
        const challenge = url.searchParams.get("hub.challenge");
        if (url.searchParams.get("hub.mode") !== "subscribe" || !challenge || challenge.length > 256 ||
            !sameSecret(url.searchParams.get("hub.verify_token") ?? undefined, account.verifyToken ?? "")) return fail(403);
        res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        res.end(challenge);
        return true;
      }
      if (req.method !== "POST") return fail(405);
      const signature = header(req, channel === "whatsapp" ? "x-hub-signature-256" : "x-telegram-bot-api-secret-token");
      if (!signature) return fail(401);
      const raw = await readRawBytes(req);
      if (!verifyMobilePost(channel, account.secret, signature, raw)) return fail(401);
      let body: unknown;
      try { body = JSON.parse(raw.toString("utf8")); } catch { return fail(400); }
      const updates = parseMobileUpdates(channel, body, account.phoneNumberId);
      if (!updates || updates.length > 100) return fail(400);
      if (updates.length) {
        release = bridge.claim();
        for (const update of updates) await bridge.receive(account, update);
      }
      publicJson(res, 200, { ok: true });
      return true;
    } catch (error) {
      const status = (error as { status?: number })?.status;
      return fail(status === 413 || status === 400 ? status : 503);
    } finally {
      release?.();
    }
  };
}
