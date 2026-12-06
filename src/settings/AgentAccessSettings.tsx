import { useEffect, useState } from 'react';
import { devicePairingNotice, readDevicePairing, unpairDevice, watchDevicePairing } from '../offline/device-pairing.ts';
import { SettingsRow } from '../shell/SettingsRow.tsx';

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function pairedSince(pairedAt: string) {
  const date = new Date(pairedAt);
  return Number.isNaN(date.getTime()) ? pairedAt : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** This browser profile's pairing with agents on this computer: on with a way to turn it off, or off with how to pair. */
export function AgentAccessSettings() {
  const read = () => ({ pairing: (() => { const store = storage(); return store ? readDevicePairing(store) : null; })(), notice: devicePairingNotice() });
  const [state, setState] = useState(read);
  const [busy, setBusy] = useState(false);
  useEffect(() => watchDevicePairing(() => setState(read())), []);

  async function turnOff() {
    const store = storage();
    if (!store) return;
    setBusy(true);
    await unpairDevice({ storage: store });
    setBusy(false);
    setState(read());
  }

  const { pairing, notice } = state;
  const description = pairing
    ? `On since ${pairedSince(pairing.pairedAt)}. Agents on this computer can read this browser's unsent edits and offer changes for you to save.`
    : 'Off. To turn it on, run projects pair on this computer. Edits in this browser save as usual either way.';
  const feedback = notice?.kind === 'failed' ? null
    : notice?.kind === 'paired' && pairing ? 'This browser is paired.'
      : notice?.kind === 'unpaired' && !pairing ? 'Agent access is off for this browser.'
        : null;

  return (
    <div className="settings-block">
      <SettingsRow id="agent-pairing" title="Agents on this computer" description={description}>
        {pairing ? (
          <button type="button" className="button" aria-describedby="setting-agent-pairing-description"
            disabled={busy} onClick={() => void turnOff()}>{busy ? 'Turning off…' : 'Turn off agent access'}</button>
        ) : null}
        {feedback ? <span className="settings-feedback" role="status">{feedback}</span> : null}
        {notice?.kind === 'failed' ? <span className="field-error" role="alert">{notice.message}</span> : null}
      </SettingsRow>
    </div>
  );
}
