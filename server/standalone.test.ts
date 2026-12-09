import { afterEach, expect, test, vi } from "vitest";

import { checkinSilenced } from "./daily-checkin.ts";
import { fetchLibraryTeam, fetchTeamCatalog } from "./team-library.ts";
import { withCatalogPictures } from "./team-library-pictures.ts";
import { createUpdateChecker } from "./update-check.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("reads the vendored catalog, pictures and template with fetch unavailable", async () => {
  vi.stubEnv("ADVANCE_GROK_TEAMS_DIR", "");
  const network = vi.fn(() => { throw new Error("Unexpected network request"); });
  vi.stubGlobal("fetch", network);
  const catalog = await withCatalogPictures(await fetchTeamCatalog());
  expect(catalog.teams.length).toBeGreaterThan(0);
  const team = catalog.teams.find((entry) => entry.folder);
  expect(team).toBeDefined();
  await expect(fetchLibraryTeam(team!.slug)).resolves.toBeDefined();
  expect(network).not.toHaveBeenCalled();
});

test("has a local stable channel and leaves remote updates and native telemetry off", async () => {
  vi.stubEnv("ADVANCE_GROK_REMOTE_UPDATES", "");
  const network = vi.fn(() => { throw new Error("Unexpected network request"); });
  vi.stubGlobal("fetch", network);
  await expect(createUpdateChecker({ current: "0.1.200", install: "docker" })()).resolves.toMatchObject({
    channel: "stable", available: false,
  });
  expect(checkinSilenced({}, { desktopManaged: false, source: false })).toBe(true);
  expect(network).not.toHaveBeenCalled();
});
