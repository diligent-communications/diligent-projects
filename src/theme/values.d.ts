export const themeSchema: 1;
export const themePrefix: '--theme-';

export interface ThemeValue {
  readonly name: string;
  readonly group: string;
  readonly label: string;
  readonly description: string;
}

export const themeValues: readonly ThemeValue[];
