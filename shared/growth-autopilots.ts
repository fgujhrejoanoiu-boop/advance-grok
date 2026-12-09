import type { GrowthPreset } from "../packages/phone-protocol/src/growth-preset.ts";
import type { RoutineInput } from "./routines.ts";

export { GROWTH_PRESETS, type GrowthPreset } from "../packages/phone-protocol/src/growth-preset.ts";

export const growthTemplates = {
  digest: {
    app: "email", tools: ["EMAIL_SEARCH_MESSAGES", "EMAIL_READ_MESSAGE"], time: "08:00", days: "*",
    prompt: "Use EMAIL_SEARCH_MESSAGES and EMAIL_READ_MESSAGE on the connected mailbox to summarize new mail since the previous digest. Group action items by sender and deadline. Deliver the digest in the run report.",
  },
  followUp: {
    app: "email", tools: ["EMAIL_LIST_MAILBOXES", "EMAIL_SEARCH_MESSAGES", "EMAIL_SAVE_DRAFT"], time: "10:00", days: "1-5",
    prompt: "Check the connected mailbox's Sent and Inbox folders using EMAIL_LIST_MAILBOXES and EMAIL_SEARCH_MESSAGES. For outreach conversations awaiting a reply for at least three business days, use EMAIL_SAVE_DRAFT to prepare one threaded follow-up. Skip opted-out recipients, replies, and threads already followed up or drafted.",
  },
  social: {
    app: "postiz", tools: ["integrationList", "postsListTool", "schedulePostTool"], time: "09:00", days: "1-5",
    prompt: "Use Postiz integrationList and postsListTool to inspect the selected channel and its queue. From the approved content and posting times specified below, schedule the next due post with schedulePostTool. Skip content already queued or published. If no approved content or destination is specified, report what is needed.",
  },
  repurpose: {
    app: "postiz", tools: ["integrationList", "postsListTool", "schedulePostTool"], time: "10:00", days: "1",
    prompt: "Use Postiz integrationList and postsListTool to find this week's published source content on the selected channel. Adapt one post to the specified audience and formats. Save the variants as Postiz drafts with schedulePostTool, reusing existing drafts to avoid duplicates. List their titles in the run report.",
  },
  nurture: {
    app: "email", tools: ["EMAIL_SEARCH_MESSAGES", "EMAIL_READ_MESSAGE", "EMAIL_SAVE_DRAFT"], time: "11:00", days: "1-5",
    prompt: "Use EMAIL_SEARCH_MESSAGES and EMAIL_READ_MESSAGE on the connected mailbox to review opted-in leads in the audience specified below. Use their sent history to choose the next step in the specified sequence and EMAIL_SAVE_DRAFT for the next due message. Skip leads who replied, opted out, finished the sequence, or already have a pending draft.",
  },
} as const satisfies Record<GrowthPreset, { app: "email" | "postiz"; tools: readonly string[]; time: string; days: string; prompt: string }>;

export function growthRoutine(preset: GrowthPreset, input: {
  botId: string; name: string; time: string; timeZone: string; instructions: string;
}): RoutineInput {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw new Error("Choose a valid time.");
  const [hour, minute] = input.time.split(":").map(Number);
  const template = growthTemplates[preset];
  return {
    botId: input.botId, name: input.name, growthPreset: preset, enabled: true, continuity: true,
    prompt: [template.prompt, input.instructions.trim()].filter(Boolean).join("\n\n"),
    schedule: { type: "cron", expression: `${minute} ${hour} * * ${template.days}`, timeZone: input.timeZone },
  };
}
