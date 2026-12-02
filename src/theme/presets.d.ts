import type { ThemePalette } from './theme.js';

export type ThemePresetInfo = { id: string; name: string; source: string };
export type ThemePreset = ThemePresetInfo & { light: ThemePalette; dark: ThemePalette };
export const themePresets: readonly ThemePreset[];
