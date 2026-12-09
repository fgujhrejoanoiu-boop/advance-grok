import { growthTemplates, type GrowthPreset } from "../shared/growth-autopilots.ts";
import type { Postiz } from "./postiz/service.ts";
import type { EmailService } from "./email/service.ts";
import type { TeamConnectionsHost } from "./host/team-connections-host.ts";
import type { RequestAuth } from "./request-auth.ts";
import { personKey } from "./person-key.ts";
import { allowsTool } from "../shared/tool-scope.ts";
import { emailAccess, type EmailBot } from "./email/host.ts";
import { serverTurnedOff } from "./drivers/agents-tool-groups.ts";
import { isRemoteMcpServer, parseStoredMcpServer } from "./mcp-registry.ts";

export interface GrowthConnections {
  store: { bot(id: string): (EmailBot & { mcpServers?: string[] | null; toolScope?: unknown }) | undefined | null };
  emailService: Pick<EmailService, "status">;
  managedPolicy: { appAllowed(slug: string): boolean };
  postiz: Pick<Postiz, "status">;
  postizEntry(): unknown;
  teamConnections: Pick<TeamConnectionsHost, "people">;
}

export function growthConnectionProblem(deps: GrowthConnections, auth: RequestAuth, preset: GrowthPreset, botId: string): string | null {
  const bot = deps.store.bot(botId);
  if (!bot) return "Choose an available bot.";
  const { app, tools } = growthTemplates[preset];
  if (!tools.every((name) => allowsTool(bot.toolScope, { kind: "mcp", server: app, name }))) return "Choose a bot with access to the required tools.";
  if (app === "email") {
    if (serverTurnedOff(bot.toolsOff, "email") || tools.some((name) => !emailAccess(bot, name).ok)) return "Give this bot access to the required email tools.";
    return deps.managedPolicy.appAllowed("email") && deps.emailService.status().state === "connected" ? null : "Connect a mailbox before turning on this autopilot.";
  }
  if (bot.mcpServers && !bot.mcpServers.includes("postiz")) return "Enable Postiz for this bot.";
  const status = deps.postiz.status();
  if (status.team && status.scope === "person") {
    const entry = parseStoredMcpServer("postiz", deps.postizEntry());
    if (auth.kind === "session" && status.how && entry.ok && isRemoteMcpServer(entry.server) && entry.server.enabled) {
      const person = personKey(auth.session);
      const { people } = deps.teamConnections;
      if (people.oauth(person).authState("postiz", entry.server.url) === "signed-in" || people.key(person, "postiz", entry.server.url) !== null) return null;
    }
    return "Connect your own Postiz account before turning on this autopilot.";
  }
  return status.state === "connected" ? null : "Connect Postiz before turning on this autopilot.";
}
