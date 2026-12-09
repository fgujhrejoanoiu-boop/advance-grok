export const GROWTH_PRESETS = ["digest", "followUp", "social", "repurpose", "nurture"] as const;
export type GrowthPreset = typeof GROWTH_PRESETS[number];

/** Identifies a bot's installed autopilot even after a rename or restart. */
export interface GrowthPresetStamp { growthPreset?: GrowthPreset }

export function isGrowthPreset(value: unknown): value is GrowthPreset {
  return GROWTH_PRESETS.some((preset) => preset === value);
}
