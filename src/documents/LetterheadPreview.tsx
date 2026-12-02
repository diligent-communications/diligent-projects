import { useEffect, useState } from 'react';
import { readBilling, type LogoRead, type SettingsView } from '../billing/http-transport.ts';
import { FormDialog } from '../shell/FormDialog.tsx';
import { loadPreviewFace } from './browser-paper-font.ts';
import { letterheadCheck, letterheadFileName, letterheadIdentity } from './paper-layouts.ts';
import type { PaperDescription } from './paper.ts';
import { PaperPreview } from './PaperPreview.tsx';

async function readLetterhead() {
  const profile = await readBilling<SettingsView>('get_settings');
  if (!profile.ok) throw new Error(profile.message);
  const { business, logo } = profile.value;
  if (!logo) return letterheadCheck(business);
  const result = await readBilling<LogoRead>('read_logo');
  if (!result.ok) throw new Error(result.message);
  if (logo.sha256 !== result.value.document.sha256) throw new Error('The logo changed. Reopen the preview.');
  return letterheadCheck(business, { ...logo, bytesBase64: result.value.bytesBase64 });
}

export default function LetterheadPreview({ onClose }: { onClose: () => void }) {
  const [preview, setPreview] = useState<{ paper: PaperDescription; logoUrl: string | null } | null>(null);
  const [error, setError] = useState('');
  const [making, setMaking] = useState(false);

  useEffect(() => {
    let active = true;
    let logoUrl: string | null = null;
    async function prepare() {
      const paper = await readLetterhead();
      const signed = paper.blocks.some((block) => block.kind === 'signature' && block.signer?.signerName.trim());
      if (signed) await loadPreviewFace();
      const logo = paper.letterhead.logo;
      if (logo) {
        const { grayscaleLogo } = await import('./paper-logo.ts');
        const bytes = Uint8Array.from(grayscaleLogo(logo));
        if (active) logoUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
      }
      if (active) setPreview({ paper, logoUrl });
    }
    void prepare().catch((failure: Error) => { if (active) setError(failure.message); });
    return () => {
      active = false;
      if (logoUrl) URL.revokeObjectURL(logoUrl);
    };
  }, []);

  async function save() {
    if (!preview || making) return;
    setMaking(true);
    setError('');
    try {
      const { renderBrowserPaper } = await import('./browser-paper.ts');
      const bytes = Uint8Array.from(await renderBrowserPaper(preview.paper, letterheadIdentity(preview.paper)));
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = letterheadFileName;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The PDF could not be saved.');
    } finally {
      setMaking(false);
    }
  }

  return (
    <FormDialog title="Letterhead preview" onClose={onClose} onSubmit={() => { void save(); }} actions={<>
      <button type="button" className="button" onClick={onClose}>Close</button>
      <button type="submit" className="button button-main" disabled={!preview || making}>{making ? 'Making PDF…' : 'PDF'}</button>
    </>}>
      <div className="paper-check">
        {error ? <p role="alert">{error}</p> : null}
        {!preview && !error ? <p role="status">Loading letterhead…</p> : null}
        {preview ? <PaperPreview paper={preview.paper} logoUrl={preview.logoUrl} /> : null}
      </div>
    </FormDialog>
  );
}
