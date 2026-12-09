import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GROWTH_PRESETS, growthRoutine, growthTemplates } from "../shared/growth-autopilots.ts";
import { EMAIL_TOOLS } from "./email/tools.ts";
import type { RequestAuth } from "./request-auth.ts";
import { RoutineManager, type RoutineManagerOptions } from "./routines.ts";
import { growthConnectionProblem, type GrowthConnections } from "./growth-autopilots.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("growth autopilots", () => {
  it.each(GROWTH_PRESETS)("%s registers a cron schedule, pauses, persists, resumes and dispatches its workflow", async (preset) => {
    const dir = mkdtempSync(join(tmpdir(), "growth-routes-"));
    dirs.push(dir);
    let now = Date.parse("2026-12-06T23:00:00Z");
    const startTurn = vi.fn<RoutineManagerOptions["startTurn"]>(async () => {});
    const options = { file: join(dir, "routines.json"), now: () => now, botState: () => "ready" as const,
      createTask: () => ({ threadId: "thread" }), startTurn };
    const routines = new RoutineManager(options);
    const input = growthRoutine(preset, { name: preset, botId: "sales", time: "08:05", timeZone: "America/New_York", instructions: "Use the Acme campaign." });
    const routine = routines.create(input);
    expect(routine.nextRunAt).toBe(Date.parse("2026-12-07T13:05:00Z"));
    expect(() => routines.create(input)).toThrow(/already has/);
    routines.update(routine.id, { enabled: false, name: "Renamed" });
    now = routine.nextRunAt!;
    await routines.tick();
    expect(startTurn).not.toHaveBeenCalled();
    const restored = new RoutineManager(options);
    expect(restored.listRoutines()).toMatchObject([{ id: routine.id, growthPreset: preset, name: "Renamed", enabled: false, nextRunAt: null }]);
    const resumed = restored.update(routine.id, { enabled: true })!;
    expect(resumed.nextRunAt).toBe(Date.parse(preset === "repurpose" ? "2026-12-14T13:05:00Z" : "2026-12-08T13:05:00Z"));
    now = resumed.nextRunAt!;
    await restored.tick();
    expect(startTurn).toHaveBeenCalledTimes(1);
    const prompt = startTurn.mock.calls[0]![2];
    expect(prompt).toContain("Use the Acme campaign.");
    for (const tool of growthTemplates[preset].tools) {
      expect(prompt).toContain(tool);
      if (growthTemplates[preset].app === "email") expect(EMAIL_TOOLS.some(({ name }) => name === tool)).toBe(true);
    }
    expect(restored.listRuns()[0]).toMatchObject({ routineId: routine.id, scheduledFor: now });
  });

  it("requires a connected account and the selected bot's tool permissions", () => {
    const auth = { kind: "loopback", scopes: ["admin"] } as unknown as RequestAuth;
    const deps = { store: { bot: () => ({ id: "sales", name: "Sales" }) }, managedPolicy: { appAllowed: () => true },
      emailService: { status: () => ({ state: "connected" }) }, postiz: { status: () => ({ state: "connected" }) },
    } as unknown as GrowthConnections;
    expect(growthConnectionProblem(deps, auth, "digest", "sales")).toBeNull();
    expect(growthConnectionProblem(deps, auth, "social", "sales")).toBeNull();
    expect(growthConnectionProblem({ ...deps, store: { bot: () => ({ id: "sales", name: "Sales", composio: false }) } }, auth, "digest", "sales")).toMatch(/access/);
    expect(growthConnectionProblem({ ...deps, store: { bot: () => ({ id: "sales", name: "Sales", mcpServers: [] }) } }, auth, "social", "sales")).toMatch(/Enable Postiz/);
    expect(growthConnectionProblem({ ...deps, managedPolicy: { appAllowed: () => false } }, auth, "digest", "sales")).toMatch(/mailbox/);
  });
});
