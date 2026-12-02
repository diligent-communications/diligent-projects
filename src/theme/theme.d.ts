export type ThemeMode = 'system' | 'light' | 'dark';
export type ThemeForm = 'light' | 'dark';
export type ThemeValues = Record<string, string>;
export type ThemeSeeds = Record<'window' | 'sidebar' | 'raised' | 'border' | 'text' | 'muted' | 'accent' | 'green' | 'yellow' | 'red', string>;
export type ThemePalette = { seeds: ThemeSeeds; set?: ThemeValues };
export type ThemeWarning = { pair: string; ratio: number; minimum: number } |
  { pair: string; hue: number; range: readonly [number, number] } |
  { pair: string; difference: number; minimum: number };
export type ThemeChoice = { mode: ThemeMode; theme: string; light?: ThemeValues; dark?: ThemeValues };
export type ThemeCopy = ThemeChoice & { schema: 1 };
export type ThemeFile = { kind: 'diligent.theme'; schema: 1; id?: string; name: string; startedFrom?: string } &
  Record<ThemeForm, ThemePalette>;
export type SavedTheme = ThemeFile & { id: string };
export type ThemeNotice = { form: ThemeForm; check: 'contrast' | 'hue_distance'; pair: string; ratio: number; least: number; message: string };
export type ThemeInspection = { colours: Record<ThemeForm, ThemeValues>; warnings: ThemeNotice[] };
type ValuesRegistry = readonly { name: string; label: string }[];
export type ThemeList = {
  revision: number;
  choice: Pick<ThemeChoice, 'mode' | 'theme'>;
  themes: Array<{ id: string; name: string; kind: 'starter'; source: string } |
    { id: string; name: string; kind: 'custom'; startedFrom?: string; seeds: Record<ThemeForm, ThemeSeeds> }>;
  chosenTheme?: SavedTheme;
};
export type ThemeValidation = ({ ok: true; theme: ThemeFile } & ThemeInspection) |
  { ok: false; code: 'invalid_theme'; message: string; details: { rule: string; path: string } } |
  { ok: false; code: 'money_colour_outside_family'; message: string;
    details: { value: string; form: ThemeForm; hue: number | null; range: readonly [number, number] } };
type ThemeStorage = Pick<Storage, 'getItem' | 'setItem'> | null;

export const themeKey: 'diligent.theme.v1';
export const themeFileLimit: number;
export const customThemeId: RegExp;
export const themeModes: readonly ThemeMode[];
export const defaultChoice: Readonly<{ mode: 'system'; theme: 'github' }>;
export const deviceScheme: '(prefers-color-scheme: dark)';

export function readTheme(storage: ThemeStorage): ThemeCopy | null;
export function writeTheme(storage: ThemeStorage, choice: ThemeChoice): void;
export function themeForm(mode: ThemeMode, device: Pick<MediaQueryList, 'matches'>): ThemeForm;
export function resolvePalette(palette: ThemePalette, form: ThemeForm): ThemeValues;
export function checkPalette(values: ThemeValues): ThemeWarning[];
export function inspectTheme(theme: Pick<ThemeFile, ThemeForm>, values: ValuesRegistry): ThemeInspection;
export function validateTheme(file: unknown, registry: { values: ValuesRegistry; presets: readonly { id: string }[] }): ThemeValidation;
export function applyMode(document: Pick<Document, 'documentElement'>, mode: ThemeMode): void;
export function applyValues(document: Pick<Document, 'documentElement'>, values?: ThemeValues): void;
export function watchDevice(device: Pick<MediaQueryList, 'addEventListener' | 'removeEventListener'>, update: () => void): () => void;
