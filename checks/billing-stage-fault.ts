import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { mock } from 'node:test';

/**
 * Make Billing saves fail creating their own stage `billing.json.<uuid>.tmp` with EISDIR, the way a folder at the stage
 * name would, until the returned function is called. Tests used a folder at the earlier fixed `billing.json.tmp` for
 * this; each save now stages under its own name (see server/jobs-stage.ts). Nothing is written and no other file is
 * affected.
 */
export function blockBillingStage(): () => void {
  const open = fs.openSync;
  const stub = mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    if (/^billing\.json\.[0-9a-f-]{36}\.tmp$/.test(basename(String(args[0])))) {
      throw Object.assign(new Error('synthetic EISDIR creating the billing.json stage'), { code: 'EISDIR', syscall: 'open' });
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    stub.mock.restore();
    syncBuiltinESMExports();
  };
}
