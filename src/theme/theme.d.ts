export type ThemeMode = 'system' | 'light' | 'dark';
export type ThemeForm = 'light' | 'dark';
export type ThemeValues = Record<string, string>;
export type ThemeSeeds = Record<'window' | 'sidebar' | 'raised' | 'border' | 'text' | 'muted' | 'accent' | 'green' | 'yellow' | 'red', string>;
export type ThemePalette = { seeds: ThemeSeeds; set: ThemeValues };
export type ThemeWarning = { pair: string; ratio: number; minimum: number } |
  { pair: string; hue: number; range: readonly [number, number] } |
  { pair: string; difference: number; minimum: number };
export type ThemeChoice = { mode: ThemeMode; theme: string; light?: ThemeValues; dark?: ThemeValues };
export type ThemeCopy = ThemeChoice & { schema: 1 };
type ThemeStorage = Pick<Storage, 'getItem' | 'setItem'> | null;

export const themeKey: 'diligent.theme.v1';
export const themeModes: readonly ThemeMode[];
export const defaultChoice: Readonly<{ mode: 'system'; theme: 'github' }>;
export const deviceScheme: '(prefers-color-scheme: dark)';

export function readTheme(storage: ThemeStorage): ThemeCopy | null;
export function writeTheme(storage: ThemeStorage, choice: ThemeChoice): void;
export function themeForm(mode: ThemeMode, device: Pick<MediaQueryList, 'matches'>): ThemeForm;
export function resolvePalette(palette: ThemePalette, form: ThemeForm): ThemeValues;
export function checkPalette(values: ThemeValues): ThemeWarning[];
export function applyMode(document: Pick<Document, 'documentElement'>, mode: ThemeMode): void;
export function applyValues(document: Pick<Document, 'documentElement'>, values?: ThemeValues): void;
export function watchDevice(device: Pick<MediaQueryList, 'addEventListener' | 'removeEventListener'>, update: () => void): () => void;
