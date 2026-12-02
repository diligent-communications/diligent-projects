import { useEffect, useState } from 'react';
import { SettingsRow } from '../shell/SettingsRow.tsx';
import { removeStatusItem, setStatusItem, type StatusItem } from '../shell/status.ts';
import './backup.css';

const statusKey = 'backup';

function countText(count: string, name: string) {
  return count + ' ' + name + (count === '1' ? '' : 's');
}

export function BackupSettings() {
  const [status, setStatus] = useState<Pick<StatusItem, 'detail' | 'tone' | 'state'> | null>(null);
  useEffect(() => {
    if (status) setStatusItem({ ...status, key: statusKey, name: status.detail, short: '' });
  }, [status]);
  useEffect(() => () => removeStatusItem(statusKey), []);

  async function download() {
    setStatus({ detail: 'Making the backup…', tone: 'busy', state: 'making' });
    try {
      const response = await fetch('/api/backup', { cache: 'no-store' });
      if (!response.ok) {
        const error = await response.json().catch(() => null) as { reason?: string } | null;
        throw new Error(error?.reason ?? 'The local API returned HTTP ' + response.status + '.');
      }
      const name = /filename="(projects-backup-\d{8}-\d{6}\.zip)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1];
      if (!name) throw new Error('The local API did not return a backup ZIP.');
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      const jobs = countText(response.headers.get('x-projects-backup-jobs') ?? '0', 'job');
      const files = countText(response.headers.get('x-projects-backup-files') ?? '0', 'file');
      const size = (blob.size / 1_000_000).toFixed(1) + ' MB';
      setStatus({ detail: 'Backup saved: ' + jobs + ', ' + files + ', ' + size, tone: 'ok', state: 'saved' });
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'The local API did not answer.';
      setStatus({ detail: 'Backup failed: ' + detail, tone: 'attention', state: 'failed' });
    }
  }

  return (
    <div className="settings-block">
      <SettingsRow id="download-backup" title="Back up everything"
        description="One file with every job, schedule, Draw, invoice, document and setting.">
        <button type="button" className="button" aria-describedby="setting-download-backup-description"
          disabled={status?.state === 'making'} onClick={() => void download()}>Download backup</button>
      </SettingsRow>
    </div>
  );
}
