import { useState } from 'react';
import { SettingsRow } from '../shell/SettingsRow.tsx';

const connectionRetry = 'Check your connection to Projects, then select Download backup again.';

function countText(count: string, name: string) {
  return count + ' ' + name + (count === '1' ? '' : 's');
}

export function BackupSettings() {
  const [status, setStatus] = useState<{ detail: string; state: 'making' | 'started' | 'failed' } | null>(null);

  async function download() {
    setStatus({ detail: 'Making the backup…', state: 'making' });
    try {
      const response = await fetch('/api/backup', { cache: 'no-store' }).catch((error: unknown) => {
        if (!(error instanceof TypeError)) throw error;
        throw new Error(connectionRetry);
      });
      if (!response.ok) {
        // Vite's local preview returns an empty plain-text 502 when its API listener is down.
        if (response.status === 502 && response.headers.get('Content-Type') === 'text/plain'
          && await response.clone().text().catch(() => null) === '') {
          throw new Error(connectionRetry);
        }
        const error = await response.json().catch(() => null) as { reason?: string } | null;
        throw new Error(error?.reason ?? 'The local API returned HTTP ' + response.status + '.');
      }
      const name = /filename="(projects-backup-\d{8}-\d{6}\.zip)"/.exec(response.headers.get('Content-Disposition') ?? '')?.[1];
      if (!name) throw new Error('The local API did not return a backup ZIP.');
      const blob = await response.blob().catch(() => { throw new Error(connectionRetry); });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      const jobs = countText(response.headers.get('x-projects-backup-jobs') ?? '0', 'job');
      const files = countText(response.headers.get('x-projects-backup-files') ?? '0', 'file');
      const size = (blob.size / 1_000_000).toFixed(1) + ' MB';
      setStatus({ detail: `Backup download started (${jobs}, ${files}, ${size}).`, state: 'started' });
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'The local API did not answer.';
      setStatus({ detail: 'Backup failed: ' + detail, state: 'failed' });
    }
  }

  return (
    <div className="settings-block">
      <SettingsRow id="download-backup" title="Back up everything"
        description="One file with every job, schedule, Draw, invoice, document and setting.">
        <button type="button" className="button" aria-describedby="setting-download-backup-description"
          disabled={status?.state === 'making'} onClick={() => void download()}>Download backup</button>
        {status && <span className={status.state === 'failed' ? 'field-error' : 'settings-feedback'}
          role={status.state === 'failed' ? 'alert' : 'status'}>{status.detail}</span>}
      </SettingsRow>
    </div>
  );
}
