import assert from 'node:assert/strict';
import test from 'node:test';
import { themePresets } from '../theme/presets.js';
import { resolvePalette } from '../theme/theme.js';

function luminance(hex: string): number {
  const channels = (hex.match(/[0-9a-f]{2}/gi) ?? []).map((pair) => parseInt(pair, 16) / 255);
  const [red, green, blue] = channels.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

test('the two existing dark sheet bands differ by at least 1.3 to 1 in all eight starters', () => {
  assert.equal(themePresets.length, 8);
  for (const { name, dark } of themePresets) {
    const { 'band-category': category, 'band-sub': subsection } = resolvePalette(dark, 'dark');
    const surfaces = [luminance(category), luminance(subsection)].sort((a, b) => b - a);
    assert.ok((surfaces[0] + 0.05) / (surfaces[1] + 0.05) >= 1.3, name);
  }
});
