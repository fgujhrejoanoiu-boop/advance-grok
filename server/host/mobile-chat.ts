import { randomBytes } from "node:crypto";
import { createMobileConnector, type MobileConnector, type MobileReply } from "../../connector/src/mobile-chat.ts";
import { liveCardKind } from "../../shared/live-approval.ts";
import { mobileChannels, type MobileChannel, type MobileChatSettings, type MobileConnection, type MobileDecision, type MobileRoute, type MobileUpdate } from "../../shared/mobile-chat.ts";
import type { ResolvedSender } from "../../shared/wire.ts";
import type { RequestOutcome } from "../contracts.ts";
import { createMobileChatStore, mobileBinding, receiptKey, type MobileBinding } from "../mobile-chat-store.ts";
import { redactSecretsInText } from "../redact.ts";
import type { RequestAuth } from "../request-auth.ts";
import { sameNameRefusal } from "../same-name-mentions.ts";
import type { SessionRegistry } from "../sessions.ts";
import type { GroupRecord, Message, Store } from "../store.ts";
import { usageTriggerFor, type UsageTrigger } from "../usage-ledger.ts";
import { MOBILE_HOOK_PATHS } from "../webhook-ingress.ts";

export type MobileObserver = (message: Message) => void;

interface Pending {
  revision: string;
  sender: string;
  threadId: string;
  requestId: string;
  messageId: string;
  botId: string;
  expires: number;
}

interface MobileDeps {
  dataDir: string;
  store: Pick<Store, "groups" | "group" | "bot" | "messagesFor">;
  sessions: Pick<SessionRegistry, "record">;
  local: () => boolean;
  enabled: () => boolean;
  visible: (auth: RequestAuth, room: GroupRecord) => boolean;
  receiver: () => { baseUrl: string; available: boolean };
  claim: () => () => void;
  previous: (threadId: string) => Promise<void> | undefined;
  start: (auth: RequestAuth, room: GroupRecord, text: string, sendId: string, observe: MobileObserver) => Promise<void>;
  decide: (auth: RequestAuth, pending: Pending, decision: MobileDecision) => Promise<boolean>;
  connector?: MobileConnector;
  now?: () => number;
}

type Activity = Pick<MobileConnection, "lastSent" | "lastReceived" | "sendFailed">;

export function createMobileChat(deps: MobileDeps) {
  const storage = createMobileChatStore(deps.dataDir);
  const connector = deps.connector ?? createMobileConnector();
  const now = deps.now ?? Date.now;
  const prompts = new Map<string, Pending>();
  const activity: Partial<Record<MobileChannel, Activity>> = {};
  const speakers = new WeakMap<object, MobileObserver>();
  const turns = new Map<string, Promise<void>>();
  const outbound = new Map<string, Promise<void>>();
  let pendingTurns = 0;

  function admin(auth: RequestAuth): boolean {
    return auth.scopes.includes("admin") && (auth.kind === "session" || (deps.local() && !auth.companionDevice && auth.trust !== "service"));
  }

  function owner(binding: MobileBinding): RequestAuth | null {
    if (!deps.enabled() || storage.current(binding.channel)?.revision !== binding.revision) return null;
    if (binding.sessionId === null) return deps.local() ? { kind: "loopback", scopes: ["admin", "client"] } : null;
    const session = deps.sessions.record(binding.sessionId);
    return session?.scopes.includes("admin") ? { kind: "session", session, scopes: session.scopes, via: "cookie" } : null;
  }

  function eligible(auth: RequestAuth, group: GroupRecord) {
    return !group.dm && group.defaultResponder.kind === "auto" && Boolean(group.setupCompletedAt || group.setupSkippedAt)
      && group.memberIds.some((id) => {
        const bot = deps.store.bot(id);
        return bot && !bot.hidden;
      }) && deps.visible(auth, group);
  }

  function resolve(binding: MobileBinding, route: MobileRoute, threadId?: string) {
    const auth = owner(binding);
    const room = deps.store.group(route.roomId);
    return auth && room && (!threadId || room.threadId === threadId) && eligible(auth, room) ? { auth, room } : null;
  }

  function callback(channel: MobileChannel) {
    return deps.receiver().baseUrl.replace(/\/+$/u, "") + MOBILE_HOOK_PATHS[channel];
  }

  function settings(auth: RequestAuth): MobileChatSettings {
    const rooms = deps.store.groups.filter((group) => eligible(auth, group)).map(({ id, name }) => ({ id, name }));
    const connections: MobileChatSettings["connections"] = {};
    for (const channel of mobileChannels) {
      const saved = storage.current(channel);
      if (saved) connections[channel] = {
        routes: saved.routes, phoneNumberId: saved.phoneNumberId, ...activity[channel],
        active: saved.routes.every((route) => Boolean(resolve(saved, route))),
        registered: saved.registeredAt === callback(channel),
      };
    }
    return { rooms, connections, callback: { telegram: callback("telegram"), whatsapp: callback("whatsapp") },
      publicReceiver: deps.receiver().available && deps.receiver().baseUrl.startsWith("https://") };
  }

  function replace(channel: MobileChannel, account?: MobileBinding) {
    const previous = storage.current(channel);
    storage.replace(channel, account);
    for (const [key, prompt] of prompts) if (prompt.revision === previous?.revision) prompts.delete(key);
    delete activity[channel];
  }

  function save(auth: RequestAuth, channel: MobileChannel, body: unknown) {
    if (!admin(auth) || !deps.enabled()) return false;
    const binding = mobileBinding(channel, body, auth.kind === "session" ? auth.session.id : null, storage.current(channel));
    if (!binding || !binding.routes.every((route) => {
      const group = deps.store.group(route.roomId);
      return group && eligible(auth, group);
    })) return false;
    replace(channel, binding);
    return true;
  }

  async function register(): Promise<boolean> {
    const saved = storage.current("telegram");
    const url = callback("telegram");
    if (!saved || !owner(saved) || !deps.receiver().available || !url.startsWith("https://")) return false;
    await connector.register(saved, url);
    if (!owner(saved)) return false;
    storage.replace("telegram", { ...saved, registeredAt: url });
    return true;
  }

  function queue(lanes: Map<string, Promise<void>>, key: string, work: () => Promise<void>) {
    const next = (lanes.get(key) ?? Promise.resolve()).then(work).catch(() => {}).finally(() => {
      if (lanes.get(key) === next) lanes.delete(key);
    });
    lanes.set(key, next);
  }

  function reply(binding: MobileBinding, route: MobileRoute, threadId: string, content: MobileReply) {
    queue(outbound, binding.channel + ":" + route.sender, async () => {
      if (!resolve(binding, route, threadId)) return;
      const status = activity[binding.channel] ??= {};
      try {
        await connector.send(binding, route.sender, content);
        status.lastSent = now();
        status.sendFailed = false;
      } catch {
        status.sendFailed = true;
      }
    });
  }

  function prune() {
    for (const [key, prompt] of prompts) if (prompt.expires <= now()) prompts.delete(key);
  }

  async function answer(binding: MobileBinding, route: MobileRoute, update: MobileUpdate, auth: RequestAuth, threadId: string) {
    if (!("decision" in update.content)) return;
    const { decision, ticket } = update.content;
    prune();
    const prompt = prompts.get(ticket);
    let accepted = false;
    if (route.approvals && prompt && prompt.revision === binding.revision && prompt.sender === update.sender && prompt.threadId === threadId) {
      // Consume before yielding to the adapter. A second tap cannot grant permission again.
      prompts.delete(ticket);
      const card = deps.store.messagesFor(threadId).find((m) => m.id === prompt.messageId)?.card;
      if (card?.requestId === prompt.requestId && liveCardKind(card) === "approval") {
        accepted = await deps.decide(auth, prompt, decision).catch(() => false);
      }
    }
    const text = !accepted ? "This approval is unavailable. Check the room in Advance Grok." : decision === "allow" ? "Allowed once." : "Denied.";
    reply(binding, route, threadId, { text, callbackId: update.callbackId });
  }

  async function run(binding: MobileBinding, route: MobileRoute, threadId: string, text: string, sendId: string) {
    await deps.previous(threadId);
    const target = resolve(binding, route, threadId);
    if (!target) return;
    const { auth, room } = target;
    const send = (message: string, ticket?: string) => reply(binding, route, threadId, { text: message, ticket });
    const members = room.memberIds.flatMap((id) => deps.store.bot(id) ?? []);
    if (sameNameRefusal(text, members, undefined, undefined) || /<attached-(?:file|image)\b/iu.test(text)) {
      send("Send plain text with an unambiguous bot name, or open the room in Advance Grok.");
      return;
    }
    let replied = false;
    const observe: MobileObserver = (message) => {
      if (!message.from || message.role !== "bot" || !resolve(binding, route, threadId)) return;
      const { botId, name } = message.from;
      const safe = (value: string) => redactSecretsInText(value, botId);
      if (message.kind === "text" && message.text?.trim()) {
        replied = true;
        send(safe(name + "\n" + message.text));
        return;
      }
      const card = message.card;
      if (!card?.requestId || card.requestType !== "permission" || liveCardKind(card) !== "approval") return;
      replied = true;
      const description = safe(name + " requests permission to use " + card.tool + "\n" + (card.subtitle || card.title));
      if (!route.approvals || card.approvalScope === "local-computer" || description.length > 850) {
        send("Review " + safe(name) + "’s request in Advance Grok.");
        return;
      }
      prune();
      const ticket = randomBytes(12).toString("hex");
      prompts.set(ticket, { revision: binding.revision, sender: route.sender, threadId, botId, messageId: message.id,
        requestId: card.requestId, expires: now() + 15 * 60_000 });
      send(description + "\n\nChoose below or reply Allow " + ticket + " or Deny " + ticket + " within 15 minutes.", ticket);
    };
    let release: (() => void) | undefined;
    try {
      release = deps.claim();
      const finished = deps.start(auth, room, text, sendId, observe);
      release();
      release = undefined;
      await finished;
      if (!replied) send("No bot replied. Check the room in Advance Grok.");
    } catch {
      send("The room couldn’t complete this message. Check it in Advance Grok.");
    } finally {
      release?.();
      for (const [key, prompt] of prompts) if (prompt.threadId === threadId && prompt.revision === binding.revision) prompts.delete(key);
    }
  }

  async function receive(binding: MobileBinding, update: MobileUpdate) {
    const route = binding.routes.find((item) => item.sender === update.sender);
    if (!route) return;
    const target = resolve(binding, route);
    if (!target) return;
    const key = receiptKey(binding, update.id);
    if (storage.seen(key)) return;
    const { threadId } = target.room;
    const content = update.content;
    // A provider can retry a busy receiver. Decisions must still reach a turn that is waiting for permission.
    if ("text" in content && pendingTurns >= 64) throw new Error("Mobile chat is busy.");
    storage.remember(key);
    (activity[binding.channel] ??= {}).lastReceived = now();
    if ("decision" in content) return answer(binding, route, update, target.auth, threadId);
    pendingTurns++;
    queue(turns, threadId, async () => {
      try { await run(binding, route, threadId, content.text, "mobile-" + key); }
      finally { pendingTurns--; }
    });
  }

  return {
    admin, settings, current: storage.current, save, register, receive, enabled: deps.enabled, claim: deps.claim,
    disconnect: (channel: MobileChannel) => replace(channel),
    bind(speaker: object, observer: MobileObserver | undefined) { if (observer) speakers.set(speaker, observer); },
    observe(speaker: object, message: Message) { speakers.get(speaker)?.(message); },
  };
}

export type MobileChat = ReturnType<typeof createMobileChat>;

interface MobileHostDeps extends Omit<MobileDeps, "start" | "decide" | "visible"> {
  visibleFor(auth: RequestAuth): { group(id: string): boolean; thread(id: string): boolean };
  budget(): void;
  messageSender(auth: RequestAuth): ResolvedSender | undefined;
  startGroupTurn(groupId: string, text: string, reply: undefined, sendId: string, mode: "chat", queueId: undefined,
    options: { via: "api"; threadId: string; sender?: ResolvedSender; trigger: UsageTrigger; mobile: MobileObserver }): unknown;
  groupSpeakers: ReadonlyMap<string, { botId: string }>;
  askMessageByRequest: ReadonlyMap<string, string>;
  cardAnswerRefusal(auth: RequestAuth, threadId: string, id: string, behavior: string): string | null;
  answeringCardAs(auth: RequestAuth, threadId: string, id: string, work: () => Promise<unknown>): Promise<void>;
  answerRequest(threadId: string, instanceId: string, id: string, behavior: MobileDecision, message: undefined, bot: { id: string; name: string }): Promise<RequestOutcome>;
}

export function createMobileChatHost(deps: MobileHostDeps) {
  return createMobileChat({
    ...deps,
    visible(auth, room) {
      const view = deps.visibleFor(auth);
      return view.group(room.id) && view.thread(room.threadId);
    },
    start(auth, room, text, sendId, mobile) {
      deps.budget();
      deps.startGroupTurn(room.id, text, undefined, sendId, "chat", undefined, {
        via: "api", threadId: room.threadId, sender: deps.messageSender(auth), trigger: usageTriggerFor(auth), mobile,
      });
      return deps.previous(room.threadId) ?? Promise.resolve();
    },
    async decide(auth, { threadId, requestId, messageId, botId }, decision) {
      const bot = deps.store.bot(botId);
      if (!bot || deps.groupSpeakers.get(threadId)?.botId !== botId ||
          deps.askMessageByRequest.get(threadId + ":" + requestId) !== messageId ||
          deps.cardAnswerRefusal(auth, threadId, requestId, decision)) return false;
      let applied = false;
      await deps.answeringCardAs(auth, threadId, requestId, async () => {
        const result = await deps.answerRequest(threadId, bot.modelSelection.instanceId, requestId, decision, undefined, bot);
        applied = result === (decision === "allow" ? "allowed-once" : "rejected");
      });
      return applied;
    },
  });
}
