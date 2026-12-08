import React from 'react';
import { readEstimateLock, type EstimateLockStatus } from '../draws/http-transport.ts';
import type { LocalRecord } from '../jobs/revision.ts';
import { isHostedSyncPaused, subscribeHostedResume } from './hosted-session.ts';

type EstimateSyncState = Pick<LocalRecord, 'baseRevision' | 'saveState' | 'snapshot'>;

export function useEstimateLock(jobId: string | null, screen: string | undefined, record: EstimateSyncState | null | undefined, reads: number) {
  const [status, setStatus] = React.useState<{ jobId: string; lock: EstimateLockStatus } | null>(null);
  const hasEstimate = Boolean(record?.snapshot.draft);
  const baseRevision = record?.baseRevision;
  const synced = record?.saveState === 'synced';
  React.useEffect(() => {
    if (!jobId || !screen || !hasEstimate || baseRevision == null) return;
    let current = true;
    let readNumber = 0;
    const refresh = () => {
      if (isHostedSyncPaused()) return;
      const request = ++readNumber;
      void readEstimateLock(jobId).then((lock) => {
        if (lock && current && request === readNumber) setStatus({ jobId, lock });
      });
    };
    refresh();
    const unsubResume = subscribeHostedResume(refresh);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    return () => {
      current = false;
      unsubResume();
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
    };
  }, [jobId, screen, hasEstimate, baseRevision, synced, reads]);
  return screen && status?.jobId === jobId ? status.lock : null;
}
