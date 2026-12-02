import issuedBeforeLineTax from '../draws/issued-before-tax.fixture.json' with { type: 'json' };
import type { InvoiceFace } from './model.ts';

export function fixtureDrawFace(): InvoiceFace {
  return structuredClone(issuedBeforeLineTax.face) as InvoiceFace;
}
