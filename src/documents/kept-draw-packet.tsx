import { useState } from 'react';
import { callDrawsOperation } from '../draws/http-transport.ts';
import { showDocument } from '../draws/draws-documents.ts';
import type { DrawPaperFile } from './paper.ts';

export type DrawPacketSelection = { jobId: string; drawId: string; invoiceId?: string };

export async function readKeptDrawPaper(selection: DrawPacketSelection, preview = false): Promise<DrawPaperFile> {
  const result = await callDrawsOperation('paper.draw', { ...selection, ...(preview ? { preview } : {}) });
  if (!result.ok) throw new Error(result.error.message);
  return result.result as DrawPaperFile;
}

export function downloadDrawPaper(file: DrawPaperFile) {
  showDocument(Uint8Array.from(atob(file.bytesBase64), (char) => char.charCodeAt(0)), file.fileName, 'download', file.mediaType);
}

export function KeptPacketDownload({ selection }: { selection: DrawPacketSelection }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  async function save() {
    setBusy(true);
    setProblem('');
    try {
      downloadDrawPaper(await readKeptDrawPaper(selection));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'The packet PDF could not be downloaded.');
    } finally {
      setBusy(false);
    }
  }
  return <>
    <button type="button" className="button" disabled={busy} onClick={() => void save()}>Download Draw packet</button>
    {problem ? <span role="alert" className="field-error">{problem}</span> : null}
  </>;
}
