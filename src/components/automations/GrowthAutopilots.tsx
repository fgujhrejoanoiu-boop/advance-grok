import { lazy, Suspense, useRef, useState } from "react";
import { GROWTH_PRESETS, growthRoutine, growthTemplates, type GrowthPreset } from "../../../shared/growth-autopilots";
import { allowsTool } from "../../../shared/tool-scope";
import { t } from "@/lib/i18n";
import { latestRoutineRun, routineDateTime, routineRunLabel, routineRunTime } from "@/lib/routine-display";
import type { Routine, RoutineRun } from "@/lib/routines";
import { api, type Bot } from "@/state/store";
import { useStoreDispatch } from "@/state/store-select";

const EmailCard = lazy(() => import("../EmailCard").then(({ EmailCard }) => ({ default: EmailCard })));
const PostizCard = lazy(() => import("../PostizCard").then(({ PostizCard }) => ({ default: PostizCard })));
type PresetBot = Pick<Bot, "id" | "name" | "toolScope" | "mcpServers">;
const button = "ui-button";
const field = "rounded-lg border border-hairline bg-inset px-2 py-1.5 text-ink";

export function GrowthAutopilots({ bots, routines, runs, onInspect }: {
  bots: PresetBot[]; routines: Routine[]; runs: RoutineRun[]; onInspect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState("");
  const bot = bots.find((item) => item.id === choice) ?? bots[0];
  return <section className="mb-4 text-[13px]">
    <button type="button" aria-expanded={open} className={button} onClick={() => setOpen(!open)}>{t("growth.title")}</button>
    {open && <div className="mt-3 space-y-3">
      <label className="flex items-center gap-2">{t("growth.bot")}
        <select className={field} value={bot?.id ?? ""} onChange={(event) => setChoice(event.target.value)}>
          {bots.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </label>
      {!bot && <p role="status">{t("growth.noBots")}</p>}
      <ul className="divide-y divide-hairline">{GROWTH_PRESETS.map((preset) => {
        const routine = routines.find((item) => item.growthPreset === preset && item.botId === bot?.id);
        return <PresetRow key={`${bot?.id}:${preset}`} {...{ preset, bot, routine, runs, onInspect }} />;
      })}</ul>
    </div>}
  </section>;
}

function PresetRow({ preset, bot, routine, runs, onInspect }: {
  preset: GrowthPreset; bot?: PresetBot; routine?: Routine; runs: RoutineRun[]; onInspect: (id: string) => void;
}) {
  const template = growthTemplates[preset];
  const name = t(`growth.${preset}.name`);
  const [setup, setSetup] = useState(false);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [time, setTime] = useState<string>(template.time);
  const [instructions, setInstructions] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const dispatch = useStoreDispatch();
  const app = template.app;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const social = app === "postiz";
  const canUse = bot && (!social || !bot.mcpServers || bot.mcpServers.includes("postiz"))
    && template.tools.every((tool) => allowsTool(bot.toolScope, { kind: "mcp", server: app, name: tool }));
  const last = routine && latestRoutineRun(routine.id, runs);
  const needsDetails = !routine && (preset === "social" || preset === "nurture");
  const toggle = async () => {
    if (pending.current || !bot) return;
    if (!routine?.enabled && (!canUse || !connected || (needsDetails && !instructions.trim()))) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const answer = routine
        ? await api<{ routine: Routine }>(`/api/routines/${encodeURIComponent(routine.id)}`, {
          method: "PATCH", body: JSON.stringify({ enabled: !routine.enabled }),
        })
        : await api<{ routine: Routine }>("/api/routines", { method: "POST", body: JSON.stringify(
          growthRoutine(preset, { botId: bot.id, time, timeZone: zone, name, instructions })) });
      dispatch({ type: "routinePatched", routine: answer.routine });
      setSetup(false);
      setConnected(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return <li className="space-y-2 py-3">
    <div className="flex items-start justify-between gap-3">
      <div><h3 className="font-medium">{name}</h3><p className="text-ink-secondary">{t(`growth.${preset}.description`)}</p></div>
      <button className={button} type="button" disabled={!bot || busy} aria-expanded={routine?.enabled ? undefined : setup}
        onClick={() => { if (routine?.enabled) void toggle(); else { setError(""); setConnected(null); setSetup(!setup); } }}>
        {t(routine?.enabled ? "routines.pause" : setup ? "growth.close" : routine ? "routines.resume" : "growth.setup")}
      </button>
    </div>
    {routine && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-secondary">
      <span>{t(routine.enabled ? "growth.on" : "growth.paused")}</span>
      {routine.nextRunAt != null && <span>{t("growth.next", { when: routineDateTime(routine.nextRunAt) })}</span>}
      {last && <span>{t("growth.last", { when: routineDateTime(routineRunTime(last)), status: routineRunLabel(last) })}</span>}
      <button type="button" className="text-accent-text" onClick={() => onInspect(routine.id)}>{t("growth.inspect")}</button>
    </div>}
    {setup && !routine?.enabled && <div className="space-y-3">
      <Suspense fallback={<p role="status">{t("growth.loading")}</p>}>
        {social ? <PostizCard onConnection={setConnected} /> : <EmailCard onConnection={setConnected} />}
      </Suspense>
      {!canUse && <p role="status">{t("growth.noTools")}</p>}
      {!routine && <>
        <label className="flex flex-wrap items-center gap-2">{t(template.days === "*" ? "growth.daily" : template.days === "1" ? "growth.monday" : "growth.weekdays")}
          <input type="time" required className={field} value={time} onChange={(event) => setTime(event.target.value)} />{zone}
        </label>
        <label className="flex flex-col gap-1">{t(`growth.${preset}.details`)}
          <textarea rows={2} maxLength={4000} required={needsDetails} className={field} value={instructions} onChange={(event) => setInstructions(event.target.value)} />
        </label>
      </>}
      <button className={button} type="button" onClick={() => void toggle()}
        disabled={busy || !canUse || !connected || (!routine && !time) || (needsDetails && !instructions.trim())}>
        {t(routine ? "routines.resume" : "growth.turnOn")}
      </button>
    </div>}
    {error && <p role="alert" className="text-danger">{error}</p>}
  </li>;
}
