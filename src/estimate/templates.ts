import starter from './template.json' with { type: 'json' };
import type { EstimateTemplate } from './model.ts';

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export function freezeTemplate(template: EstimateTemplate): EstimateTemplate {
  return freeze(structuredClone(template));
}

export const starterTemplate = freezeTemplate(starter);
export const templates: readonly EstimateTemplate[] = [starterTemplate];

export function estimateTemplate(id: string): EstimateTemplate | undefined {
  return templates.find((template) => template.id === id);
}
