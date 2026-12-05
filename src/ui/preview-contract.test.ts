import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer as createViteServer, type ViteDevServer } from 'vite';
import { syntheticContractBusiness, syntheticContractWording } from '../../checks/contract-paper-fixture.ts';
import { createJobStore } from '../../server/job-store.ts';
import { runOperation, type OperationAnswer } from '../../server/operations.ts';
import {
  contractPacketTextMode,
  frameContractPacket,
  type ContractPacketDocument,
} from '../documents/contract-packet.ts';
import { prepareRecordSigned } from './contract-transport.ts';
import type { ContractPaperPreviewFile } from './preview-read.ts';
import { openRecordSigned, recordSignedView } from './record-signed-state.ts';
import { loadSyntheticNoticeForm, useSyntheticNoticeForm } from '../../checks/approved-form-fixture.ts';
import { after as noticeFormAfter, before as noticeFormBefore } from 'node:test';

useSyntheticNoticeForm({ before: noticeFormBefore, after: noticeFormAfter });

type PreviewModule = typeof import('./PreviewScreen.tsx');
type PacketPreviewModule = typeof import('./PacketPreview.tsx');
type ContractPreviewModule = typeof import('../documents/ContractPaperPreview.tsx');
type ContractBarModule = typeof import('./ContractBar.tsx');
type HookedElement = ReactElement<Record<string, unknown>>;

let vite: ViteDevServer;
let mounted: ReturnType<typeof hookFrame>;
const wiringHooks = {
  useState: <T>(initial: T | (() => T)) => mounted.state(initial),
  useRef: <T>(initial: T) => mounted.state(() => ({ current: initial }))[0],
  useEffect: (effect: () => void | (() => void), deps?: unknown[]) => mounted.effect(effect, deps),
  useLayoutEffect: (effect: () => void | (() => void), deps?: unknown[]) => mounted.effect(effect, deps),
};
const hooksKey = Symbol.for('projects.preview-contract.wiring-test');

before(async () => {
  Object.assign(globalThis, { [hooksKey]: wiringHooks });
  const hooks = 'virtual:preview-contract-test-hooks';
  vite = await createViteServer({
    root: fileURLToPath(new URL('../..', import.meta.url)),
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [{
      name: 'preview-contract-wiring',
      enforce: 'pre',
      resolveId(id) { if (id === hooks) return '\0' + hooks; },
      load(id) {
        if (id === '\0' + hooks) return `export const { useState, useRef, useEffect, useLayoutEffect } = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(hooksKey))})];`;
      },
      transform(source, id) {
        if (!id.endsWith('?wiring')) return;
        return source.replace(/import \{ ([^}]+) \} from 'react';/, (_, imports: string) => {
          const replaced = imports.split(', ').filter((name) => name in wiringHooks);
          const kept = imports.split(', ').filter((name) => !replaced.includes(name));
          return `${kept.length ? `import { ${kept.join(', ')} } from 'react';` : ''}
            import { ${replaced.join(', ')} } from '${hooks}';`;
        });
      },
    }],
  });
});

after(async () => {
  delete (globalThis as Record<symbol, unknown>)[hooksKey];
  await vite?.close();
});

function elements(node: ReactNode): HookedElement[] {
  if (!node) return [];
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement(node)) return [];
  const element = node as HookedElement;
  return [element, ...elements(element.props.children as ReactNode)];
}

function hookFrame() {
  const slots: unknown[] = [];
  const cleanups = new Map<number, () => void>();
  const pending: Array<() => void> = [];
  let cursor = 0;
  return {
    state<T>(initial: T | (() => T)) {
      const index = cursor++;
      if (!(index in slots)) {
        let value = typeof initial === 'function' ? (initial as () => T)() : initial;
        slots[index] = [() => value, (update: T | ((current: T) => T)) => {
          value = typeof update === 'function' ? (update as (current: T) => T)(value) : update;
        }];
      }
      const [get, set] = slots[index] as [() => T, (update: T | ((current: T) => T)) => void];
      return [get(), set] as const;
    },
    effect(effect: () => void | (() => void), deps?: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as unknown[] | undefined;
      if (deps && previous && deps.length === previous.length && deps.every((value, i) => Object.is(value, previous[i]))) return;
      slots[index] = deps;
      pending.push(() => {
        cleanups.get(index)?.();
        const cleanup = effect();
        if (cleanup) cleanups.set(index, cleanup);
      });
    },
    render<T>(component: () => T) {
      mounted = this;
      cursor = 0;
      const tree = component();
      pending.splice(0).forEach((effect) => effect());
      return tree;
    },
    unmount() { cleanups.forEach((cleanup) => cleanup()); },
  };
}

function pdfPageCount(bytesBase64: string): number {
  const text = Buffer.from(bytesBase64, 'base64').toString('latin1');
  const matches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 0;
}

function ok<T>(answer: OperationAnswer): T {
  if (!answer.ok) assert.fail(`${answer.operation}: ${answer.error.code} - ${answer.error.message}`);
  return answer.result as T;
}

function fullWordingPack() {
  return {
    schema: 'wording-pack/v1',
    source: 'Synthetic legal pack',
    sample: false,
    papers: {
      'contract.terms': { body: syntheticContractWording.terms.body },
      'contract.defect_notice': {
        title: syntheticContractWording.defectNotice.title,
        citation: syntheticContractWording.defectNotice.citation,
        body: syntheticContractWording.defectNotice.body,
      },
      'contract.customer_notice': {
        title: syntheticContractWording.customerNotice.title,
        citation: syntheticContractWording.customerNotice.citation,
        body: syntheticContractWording.customerNotice.body,
        note: syntheticContractWording.customerNotice.note,
      },
    },
  };
}

function createEstimateJob(
  run: (name: string, input?: Record<string, unknown>) => unknown,
  jobId: string,
  customerName: string,
  siteLabel: string,
  markupBps = 2000,
) {
  run('job.create', { jobId, customerName, siteLabel });
  let rev = (run('estimate.start', { jobId, baseRevision: 1, requestId: `start-${jobId}` }) as { revision: number }).revision;
  rev = (run('estimate.set_default_markup', { jobId, baseRevision: rev, requestId: `mu-${jobId}`, markupBps }) as { revision: number }).revision;
  rev = (run('estimate.set_tax_rate', { jobId, baseRevision: rev, requestId: `tax-${jobId}`, taxRateBps: 850 }) as { revision: number }).revision;
  const readEst = run('estimate.read', { jobId }) as { rows: Array<{ kind: string; lineId?: string }> };
  const lineRows = readEst.rows.filter((r): r is { kind: 'line'; lineId: string } => r.kind === 'line' && typeof r.lineId === 'string');
  for (const [i, row] of lineRows.entries()) {
    rev = (run('estimate.set_quantity', { jobId, baseRevision: rev, requestId: `q-${jobId}-${i}`, lineId: row.lineId, quantity: 1 }) as { revision: number }).revision;
    rev = (run('estimate.put_line', { jobId, baseRevision: rev, requestId: `m-${jobId}-${i}`, lineId: row.lineId, markupBps }) as { revision: number }).revision;
  }
  return rev;
}

function previewProps(
  store: ReturnType<typeof createJobStore>,
  jobId: string,
  downloaded: ContractPaperPreviewFile[],
): Parameters<PreviewModule['PreviewScreen']>[0] {
  const { snapshot, revision } = store.readJob(jobId)!;
  const props: Parameters<PreviewModule['PreviewScreen']>[0] = {
    record: {
      snapshot, baseRevision: revision, pending: null, conflict: null, tabNotice: null, saveState: 'synced',
      documentSync: {}, documentLocal: {}, pinnedPreview: null, localRevision: 1, stored: true,
      browserSaveError: false, writerId: 'synthetic-tab',
    },
    unsavedEdit: false,
    loadRefreshSettled: true,
    refreshSavedCopy: async () => {},
    isCurrent: (record) => props.record === record,
    onPin: (record) => { props.record = record; },
    view: 'contract',
    onViewChange: () => {},
    onDownloadContract: (file) => downloaded.push(file),
  };
  return props;
}

function installStoreFetch(store: ReturnType<typeof createJobStore>, today: () => string, log?: string[]) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    const match = target.match(/\/api\/operations\/(.+)$/);
    assert.ok(match, `unexpected URL: ${target}`);
    const op = match[1];
    log?.push(op);
    const body = init?.body ? JSON.parse(String(init.body)) as { input?: Record<string, unknown>; actor?: { kind: 'person' | 'agent' } } : {};
    const answer = runOperation(store, op, body.input ?? {}, body.actor ?? { kind: 'person' }, undefined, today);
    const status = answer.ok ? 200 : answer.error.code === 'paper_file_damaged' ? 500 : answer.error.code === 'paper_not_kept' ? 404 : answer.error.code === 'contract_not_ready' ? 422 : 409;
    return new Response(JSON.stringify(answer), { status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
}

async function flushRenders<T>(frame: ReturnType<typeof hookFrame>, render: () => T, passes = 6): Promise<T> {
  let tree = frame.render(render);
  for (let i = 0; i < passes; i += 1) {
    await setImmediate();
    tree = frame.render(render);
  }
  return tree;
}

test('Contract Preview shows missing-setup readiness with Open Settings, completes setup on same acceptance, edits and freezes project name, keeps exact PDF, and enables signing', async () => {
  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as PreviewModule;
  const { ContractPaperPreview } = await vite.ssrLoadModule('/src/documents/ContractPaperPreview.tsx') as ContractPreviewModule;
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as ContractBarModule;
  const { ContractBar: WiredContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx?wiring') as ContractBarModule;
  const directory = mkdtempSync(join(tmpdir(), 'projects-preview-contract-'));
  const frame = hookFrame();
  const barFrame = hookFrame();
  const browser = new EventTarget();
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;

  try {
    const store = createJobStore(directory);
    const jobId = 'synthetic-contract-preview';
    const today = () => '2026-12-03';
    const run = (name: string, input: Record<string, unknown> = {}) =>
      ok(runOperation(store, name, input, { kind: 'person' }, undefined, today));

    const rev = createEstimateJob(run, jobId, 'Synthetic Family', '742 Cedar Lane');
    run('estimate.accept', {
      jobId,
      estimateRevision: rev,
      requestId: 'accept-1',
    });
    const packetDigest = (run('estimate.lock_status', { jobId }) as { packet: { digest: string } }).packet.digest;

    const downloaded: ContractPaperPreviewFile[] = [];
    const props = previewProps(store, jobId, downloaded);
    Object.assign(globalThis, {
      window: Object.assign(browser, { atob: globalThis.atob, btoa: globalThis.btoa, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }),
      fetch: installStoreFetch(store, today),
    });
    const renderScreen = () => PreviewScreen(props);

    // 1. Missing setup: renders draft ContractPaperPreview + readiness strip + Open Settings, disables Keep/Download/Record signed.
    const missingTree = await flushRenders(frame, renderScreen);
    const missingNodes = elements(missingTree);
    const draftPreviewNode = missingNodes.find((n) => n.type === ContractPaperPreview);
    assert.ok(draftPreviewNode, 'modern locked acceptance should render ContractPaperPreview');
    const draftDoc = draftPreviewNode.props.paper as ContractPacketDocument;
    assert.equal(draftDoc.mark, 'DRAFT');
    assert.equal(draftDoc.subject, '742 Cedar Lane');

    const draftBar = missingNodes.find((n) => n.type === ContractBar);
    assert.ok(draftBar);
    const draftKeepProps = draftBar.props.contractKeep as {
      kept: boolean;
      canKeep: boolean;
      readiness: { customerReady: boolean; issues: string[] } | null;
      projectName: string;
      onKeep: () => void;
    };
    assert.equal(draftKeepProps.kept, false);
    assert.equal(draftKeepProps.canKeep, false);
    assert.equal(draftKeepProps.readiness?.customerReady, false);
    assert.ok((draftKeepProps.readiness?.issues.length ?? 0) > 0);
    assert.equal(draftKeepProps.projectName, '742 Cedar Lane');

    const missingActions = missingNodes.find((n) => n.props.actions)?.props.actions as ReactNode;
    const downloadWhileUnkept = elements(missingActions).find((n) => n.type === 'button' && n.props.children === 'Download PDF');
    assert.ok(downloadWhileUnkept);
    assert.equal(downloadWhileUnkept.props.disabled, true);

    const barTreeWhileMissing = await flushRenders(barFrame, () => WiredContractBar(draftBar.props as Parameters<typeof ContractBar>[0]));
    const barHtmlWhileMissing = renderToStaticMarkup(barTreeWhileMissing);
    assert.match(barHtmlWhileMissing, /Open Settings/);
    assert.match(barHtmlWhileMissing, /#\/settings/);
    assert.match(barHtmlWhileMissing, /Keep contract/);
    const recordBtnWhileMissing = elements(barTreeWhileMissing).find((n) => n.type === 'button' && n.props.children === 'Record signed');
    assert.ok(recordBtnWhileMissing);
    assert.equal(recordBtnWhileMissing.props.disabled, true);

    // 2. Complete setup against the SAME acceptance (without reaccepting), then focus refresh unlocks Keep contract.
    const settings = run('billing.get_settings') as { revision: number };
    run('billing.update_settings', {
      baseRevision: settings.revision,
      requestId: 'biz-1',
      business: {
        name: syntheticContractBusiness.name,
        address: syntheticContractBusiness.address,
        phone: syntheticContractBusiness.phone,
        email: syntheticContractBusiness.email,
        website: syntheticContractBusiness.website,
        signerName: syntheticContractBusiness.signerName,
        signerTitle: syntheticContractBusiness.signerTitle,
        contractorRegistrationNumber: syntheticContractBusiness.contractorRegistrationNumber,
        contractorRegistrationExpirationDate: syntheticContractBusiness.contractorRegistrationExpirationDate,
        contractorBondOrDepositCents: syntheticContractBusiness.contractorBondOrDepositCents,
      },
    });
    const wording = run('documents.wording_status') as { revision: number };
    run('documents.load_wording', {
      baseRevision: wording.revision,
      requestId: 'wording-1',
      pack: fullWordingPack(),
    });
    loadSyntheticNoticeForm(run);

    browser.dispatchEvent(new Event('focus'));
    const readyTree = await flushRenders(frame, renderScreen);
    const readyBar = elements(readyTree).find((n) => n.type === ContractBar);
    assert.ok(readyBar);
    const readyKeep = readyBar.props.contractKeep as {
      kept: boolean;
      canKeep: boolean;
      readiness: { customerReady: boolean } | null;
      onProjectNameChange: (value: string) => void;
      onKeep: () => void;
    };
    assert.equal(readyKeep.kept, false);
    assert.equal(readyKeep.canKeep, true);
    assert.equal(readyKeep.readiness?.customerReady, true);

    // 3. Edit Project name and click Keep contract -> freezes custom projectName, hides keep controls, enables Download PDF and Record signed.
    readyKeep.onProjectNameChange('Synthetic Cedar Custom Residence');
    const editedTree = await flushRenders(frame, renderScreen, 2);
    const editedBar = elements(editedTree).find((n) => n.type === ContractBar);
    assert.ok(editedBar);
    const editedKeep = editedBar.props.contractKeep as { projectName: string; onKeep: () => void };
    assert.equal(editedKeep.projectName, 'Synthetic Cedar Custom Residence');

    editedKeep.onKeep();
    const keptTree = await flushRenders(frame, renderScreen, 8);
    const keptNodes = elements(keptTree);
    const keptPreviewNode = keptNodes.find((n) => n.type === ContractPaperPreview);
    assert.ok(keptPreviewNode);
    const keptDoc = keptPreviewNode.props.paper as ContractPacketDocument;
    assert.equal(keptDoc.mark, undefined);
    assert.equal(keptDoc.subject, 'Synthetic Cedar Custom Residence');

    const keptFile = run('paper.contract', { jobId, revision: rev }) as { sha256: string; bytesBase64: string };
    const framed = frameContractPacket(keptDoc, contractPacketTextMode(keptDoc));
    assert.equal(framed.pages.length, pdfPageCount(keptFile.bytesBase64));

    const keptSvgHtml = renderToStaticMarkup(createElement(ContractPaperPreview, { paper: keptDoc }));
    assert.equal((keptSvgHtml.match(/<svg /g) ?? []).length, framed.pages.length);
    assert.doesNotMatch(keptSvgHtml, /Open Settings|Keep contract|Record signed/);

    const keptActions = keptNodes.find((n) => n.props.actions)?.props.actions as ReactNode;
    const downloadAfterKeep = elements(keptActions).find((n) => n.type === 'button' && n.props.children === 'Download PDF');
    assert.ok(downloadAfterKeep);
    assert.equal(downloadAfterKeep.props.disabled, false);
    (downloadAfterKeep.props.onClick as () => void)();
    assert.equal(downloaded.length, 1);
    assert.equal(downloaded[0]?.sha256, keptFile.sha256);
    assert.equal(downloaded[0]?.bytesBase64, keptFile.bytesBase64);

    const keptBar = keptNodes.find((n) => n.type === ContractBar);
    assert.ok(keptBar);
    const shownPaper = keptBar.props.paper as {
      acceptedRevision: number;
      packetDigest: string;
      contractPaperSha256?: string;
    };
    assert.equal(shownPaper.acceptedRevision, rev);
    assert.equal(shownPaper.packetDigest, packetDigest);
    assert.equal(shownPaper.contractPaperSha256, keptFile.sha256);

    const barTreeAfterKeep = await flushRenders(barFrame, () => WiredContractBar(keptBar.props as Parameters<typeof ContractBar>[0]));
    const barHtmlAfterKeep = renderToStaticMarkup(barTreeAfterKeep);
    assert.doesNotMatch(barHtmlAfterKeep, /Keep contract/);
    assert.match(keptSvgHtml, /Synthetic Cedar Custom Residence/);
    const recordBtnAfterKeep = elements(barTreeAfterKeep).find((n) => n.type === 'button' && n.props.children === 'Record signed');
    assert.ok(recordBtnAfterKeep);
    assert.equal(recordBtnAfterKeep.props.disabled, false);

    // Verify prepareRecordSigned carries exact packetDigest and contractPaperSha256.
    const prepared = await prepareRecordSigned(
      {
        jobId,
        baseRevision: 2,
        acceptedRevision: rev,
        packetDigest,
        contractPaperSha256: keptFile.sha256,
        projectName: 'Synthetic Cedar Custom Residence',
        amountCents: 6_249_600,
      },
      'req-sign-contract',
      { signedBy: 'Synthetic Owner', signedOn: today() },
    );
    assert.equal(prepared.ok, true);
    if (prepared.ok) {
      assert.equal(prepared.value.estimateRevision, rev);
      assert.equal(prepared.value.packetDigest, packetDigest);
      assert.equal(prepared.value.contractPaperSha256, keptFile.sha256);
    }

    // Verify RecordSignedDialog stops cleanly if contractPaperSha256 does not match the shown paper.
    const mismatchState = openRecordSigned(
      {
        jobId,
        baseRevision: 2,
        acceptedRevision: rev,
        packetDigest,
        contractPaperSha256: keptFile.sha256,
        projectName: 'Synthetic Cedar Custom Residence',
        amountCents: 6_249_600,
      },
      { acceptedRevision: rev, packetDigest, contractPaperSha256: '0'.repeat(64) },
      'req-mismatch',
    );
    const mismatchView = recordSignedView(mismatchState);
    assert.equal(mismatchView.canSubmit, false);
    assert.equal(mismatchView.stopped, true);
  } finally {
    frame.unmount();
    barFrame.unmount();
    Object.assign(globalThis, { fetch: originalFetch, window: originalWindow });
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Cost-Plus acceptance renders ContractPaperPreview, keeps, and disables Download/signing on damaged kept file; legacy acceptance stays on PacketPreview and Print', async () => {
  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as PreviewModule;
  const { PacketPreview } = await vite.ssrLoadModule('/src/ui/PacketPreview.tsx') as PacketPreviewModule;
  const { ContractPaperPreview } = await vite.ssrLoadModule('/src/documents/ContractPaperPreview.tsx') as ContractPreviewModule;
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as ContractBarModule;
  const { ContractBar: WiredContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx?wiring') as ContractBarModule;
  const directory = mkdtempSync(join(tmpdir(), 'projects-preview-contract-cp-'));
  const frame = hookFrame();
  const barFrame = hookFrame();
  const legacyFrame = hookFrame();
  const browser = new EventTarget();
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;

  try {
    const store = createJobStore(directory);
    const today = () => '2026-12-03';
    const run = (name: string, input: Record<string, unknown> = {}) =>
      ok(runOperation(store, name, input, { kind: 'person' }, undefined, today));

    const settings = run('billing.get_settings') as { revision: number };
    run('billing.update_settings', {
      baseRevision: settings.revision,
      requestId: 'biz-cp',
      business: {
        name: syntheticContractBusiness.name,
        address: syntheticContractBusiness.address,
        phone: syntheticContractBusiness.phone,
        email: syntheticContractBusiness.email,
        website: syntheticContractBusiness.website,
        signerName: syntheticContractBusiness.signerName,
        signerTitle: syntheticContractBusiness.signerTitle,
        contractorRegistrationNumber: syntheticContractBusiness.contractorRegistrationNumber,
        contractorRegistrationExpirationDate: syntheticContractBusiness.contractorRegistrationExpirationDate,
        contractorBondOrDepositCents: syntheticContractBusiness.contractorBondOrDepositCents,
      },
    });
    const wording = run('documents.wording_status') as { revision: number };
    run('documents.load_wording', {
      baseRevision: wording.revision,
      requestId: 'wording-cp',
      pack: fullWordingPack(),
    });
    loadSyntheticNoticeForm(run);

    // Cost-Plus job
    const cpJob = 'synthetic-cost-plus';
    const cpRev = createEstimateJob(run, cpJob, 'Synthetic Cost-Plus Owner', '815 Pine Avenue', 1800);
    const cpAccept = run('estimate.accept', {
      jobId: cpJob,
      estimateRevision: cpRev,
      requestId: 'cp-accept',
      pricing: 'cost_plus',
    }) as { revision: number };
    const cpDigest = (run('estimate.lock_status', { jobId: cpJob }) as { packet: { digest: string } }).packet.digest;
    const cpKeep = run('contract.keep_paper', {
      jobId: cpJob,
      baseRevision: cpAccept.revision,
      requestId: 'cp-keep',
      estimateRevision: cpRev,
      packetDigest: cpDigest,
    }) as { data: { paper: { sha256: string } } };

    const cpProps = previewProps(store, cpJob, []);
    Object.assign(globalThis, {
      window: Object.assign(browser, { atob: globalThis.atob, btoa: globalThis.btoa, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }),
      fetch: installStoreFetch(store, today),
    });
    const cpTree = await flushRenders(frame, () => PreviewScreen(cpProps));
    const cpNodes = elements(cpTree);
    const cpPreview = cpNodes.find((n) => n.type === ContractPaperPreview);
    assert.ok(cpPreview, 'Cost-Plus acceptance should render ContractPaperPreview');
    assert.equal((cpPreview.props.paper as ContractPacketDocument).acceptance.pricingKind, 'cost_plus');

    // Damage the kept contract PDF on disk -> Download PDF and Record signed both disable cleanly.
    const pdfPath = join(directory, 'paper', cpKeep.data.paper.sha256, 'file.pdf');
    const rawPdf = readFileSync(pdfPath);
    rawPdf[rawPdf.length - 1] ^= 0xff;
    writeFileSync(pdfPath, rawPdf);

    browser.dispatchEvent(new Event('focus'));
    const damagedTree = await flushRenders(frame, () => PreviewScreen(cpProps));
    const damagedNodes = elements(damagedTree);
    const damagedActions = damagedNodes.find((n) => n.props.actions)?.props.actions as ReactNode;
    const damagedDownload = elements(damagedActions).find((n) => n.type === 'button' && n.props.children === 'Download PDF');
    assert.ok(damagedDownload);
    assert.equal(damagedDownload.props.disabled, true);
    const damagedBar = damagedNodes.find((n) => n.type === ContractBar);
    assert.ok(damagedBar);
    const damagedBarTree = await flushRenders(barFrame, () => WiredContractBar(damagedBar.props as Parameters<typeof ContractBar>[0]));
    const damagedRecordBtn = elements(damagedBarTree).find((n) => n.type === 'button' && n.props.children === 'Record signed');
    assert.ok(damagedRecordBtn);
    assert.equal(damagedRecordBtn.props.disabled, true);

    // Legacy acceptance without proposalPaper keeps PacketPreview + Print without calling paper.contract.
    const legacyJob = 'synthetic-legacy-preview';
    const legRev = createEstimateJob(run, legacyJob, 'Synthetic Legacy Family', '100 Maple Road');
    run('estimate.accept', { jobId: legacyJob, estimateRevision: legRev, requestId: 'leg-accept' });

    const drawsPath = join(directory, 'draws.json');
    const drawsJson = JSON.parse(readFileSync(drawsPath, 'utf8')) as {
      jobs: Record<string, { book: { acceptedPackets: Array<Record<string, unknown>> } }>;
    };
    delete drawsJson.jobs[legacyJob]!.book.acceptedPackets[0]!.proposalPaper;
    delete drawsJson.jobs[legacyJob]!.book.acceptedPackets[0]!.proposalLayout;
    writeFileSync(drawsPath, JSON.stringify(drawsJson, null, 2));
    const legacyStore = createJobStore(directory);

    const calledOps: string[] = [];
    const legProps = previewProps(legacyStore, legacyJob, []);
    Object.assign(globalThis, { fetch: installStoreFetch(legacyStore, today, calledOps) });
    const legacyTree = await flushRenders(legacyFrame, () => PreviewScreen(legProps));
    const legacyNodes = elements(legacyTree);
    assert.ok(legacyNodes.some((n) => n.type === PacketPreview), 'legacy acceptance should stay on PacketPreview');
    assert.ok(!legacyNodes.some((n) => n.type === ContractPaperPreview));
    const legacyActions = legacyNodes.find((n) => n.props.actions)?.props.actions as ReactNode;
    assert.ok(elements(legacyActions).some((n) => n.type === 'button' && n.props.children === 'Print'));
    assert.ok(!calledOps.includes('paper.contract'), 'legacy acceptance must not call paper.contract');
  } finally {
    frame.unmount();
    barFrame.unmount();
    legacyFrame.unmount();
    Object.assign(globalThis, { fetch: originalFetch, window: originalWindow });
    rmSync(directory, { recursive: true, force: true });
  }
});

test('unsupported composition pricing (mixed, Cost-Plus allowance, ambiguous Cost-Plus fee) falls back to PacketPreview, Print, and Record signed while opening Draw issue; transport failure does not fall back', async () => {
  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as PreviewModule;
  const { PacketPreview } = await vite.ssrLoadModule('/src/ui/PacketPreview.tsx') as PacketPreviewModule;
  const { ContractPaperPreview } = await vite.ssrLoadModule('/src/documents/ContractPaperPreview.tsx') as ContractPreviewModule;
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as ContractBarModule;
  const { ContractBar: WiredContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx?wiring') as ContractBarModule;
  const directory = mkdtempSync(join(tmpdir(), 'projects-preview-contract-fallback-'));
  const browser = new EventTarget();
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;

  try {
    const store = createJobStore(directory);
    const today = () => '2026-12-03';
    const run = (name: string, input: Record<string, unknown> = {}) =>
      ok(runOperation(store, name, input, { kind: 'person' }, undefined, today));

    const settings = run('billing.get_settings') as { revision: number };
    run('billing.update_settings', {
      baseRevision: settings.revision,
      requestId: 'biz-fb',
      business: {
        name: syntheticContractBusiness.name,
        address: syntheticContractBusiness.address,
        phone: syntheticContractBusiness.phone,
        email: syntheticContractBusiness.email,
        website: syntheticContractBusiness.website,
        signerName: syntheticContractBusiness.signerName,
        signerTitle: syntheticContractBusiness.signerTitle,
        contractorRegistrationNumber: syntheticContractBusiness.contractorRegistrationNumber,
        contractorRegistrationExpirationDate: syntheticContractBusiness.contractorRegistrationExpirationDate,
        contractorBondOrDepositCents: syntheticContractBusiness.contractorBondOrDepositCents,
      },
    });
    const wording = run('documents.wording_status') as { revision: number };
    run('documents.load_wording', {
      baseRevision: wording.revision,
      requestId: 'wording-fb',
      pack: fullWordingPack(),
    });
    loadSyntheticNoticeForm(run);

    // 1. Mixed pricing: fixed-price book with one Cost-Plus line + kept proposal.
    const mixedJob = 'synthetic-mixed-fallback';
    const mixedRev = createEstimateJob(run, mixedJob, 'Synthetic Mixed Owner', '200 Oak Ave');
    const mixedEst = run('estimate.read', { jobId: mixedJob }) as { rows: Array<{ kind: string; lineId?: string }> };
    const firstLineId = mixedEst.rows.find((r) => r.kind === 'line' && r.lineId)?.lineId!;
    const mixedAccept = run('estimate.accept', {
      jobId: mixedJob,
      estimateRevision: mixedRev,
      requestId: 'mixed-accept',
      pricing: 'fixed_price',
      costPlus: { lineIds: [firstLineId] },
    }) as { revision: number };
    const mixedLock = run('estimate.lock_status', { jobId: mixedJob }) as {
      proposalPaper: { sha256: string } | null;
      packet: { digest: string };
    };
    assert.ok(mixedLock.proposalPaper, 'mixed acceptance has a kept proposal PDF');

    // 2. Cost-Plus with an allowance item.
    const cpAllowJob = 'synthetic-cp-allowance-fallback';
    let cpAllowRev = createEstimateJob(run, cpAllowJob, 'Synthetic CP Allow Owner', '201 Oak Ave', 1800);
    const cpAllowEst = run('estimate.read', { jobId: cpAllowJob }) as { categories: Array<{ categoryId: string }> };
    cpAllowRev = (run('estimate.put_item', {
      jobId: cpAllowJob,
      baseRevision: cpAllowRev,
      requestId: 'cp-allow-item',
      itemId: 'allow-tile',
      categoryId: cpAllowEst.categories[0]!.categoryId,
      code: '0930',
      name: 'Tile allowance',
      allowance: true,
      specification: 'Tile material allowance.',
    }) as { revision: number }).revision;
    cpAllowRev = (run('estimate.put_line', {
      jobId: cpAllowJob,
      baseRevision: cpAllowRev,
      requestId: 'cp-allow-line',
      lineId: 'allow-tile-line',
      itemId: 'allow-tile',
      name: 'Tile allowance package',
      unit: 'lot',
      quantityThousandths: 1000,
      unitCostCents: 150_000,
      markupBps: 1800,
      taxable: true,
    }) as { revision: number }).revision;
    run('estimate.accept', {
      jobId: cpAllowJob,
      estimateRevision: cpAllowRev,
      requestId: 'cp-allow-accept',
      pricing: 'cost_plus',
    });

    // 3. Cost-Plus with ambiguous (varying) line markups.
    const cpAmbigJob = 'synthetic-cp-ambig-fallback';
    let cpAmbigRev = createEstimateJob(run, cpAmbigJob, 'Synthetic CP Ambig Owner', '202 Oak Ave', 1800);
    const cpAmbigEst = run('estimate.read', { jobId: cpAmbigJob }) as { rows: Array<{ kind: string; lineId?: string }> };
    const cpAmbigLines = cpAmbigEst.rows.filter((r): r is { kind: 'line'; lineId: string } => r.kind === 'line' && Boolean(r.lineId));
    cpAmbigRev = (run('estimate.put_line', {
      jobId: cpAmbigJob,
      baseRevision: cpAmbigRev,
      requestId: 'cp-ambig-mu',
      lineId: cpAmbigLines[1]!.lineId,
      markupBps: 2500,
    }) as { revision: number }).revision;
    run('estimate.accept', {
      jobId: cpAmbigJob,
      estimateRevision: cpAmbigRev,
      requestId: 'cp-ambig-accept',
      pricing: 'cost_plus',
    });

    Object.assign(globalThis, {
      window: Object.assign(browser, { atob: globalThis.atob, btoa: globalThis.btoa, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }),
      fetch: installStoreFetch(store, today),
    });

    for (const fallbackJobId of [mixedJob, cpAllowJob, cpAmbigJob]) {
      const fFrame = hookFrame();
      const bFrame = hookFrame();
      try {
        const props = previewProps(store, fallbackJobId, []);
        const tree = await flushRenders(fFrame, () => PreviewScreen(props));
        const nodes = elements(tree);
        assert.ok(nodes.some((n) => n.type === PacketPreview), `${fallbackJobId} should fall back to PacketPreview`);
        assert.ok(!nodes.some((n) => n.type === ContractPaperPreview), `${fallbackJobId} must not show ContractPaperPreview`);
        const actions = nodes.find((n) => n.props.actions)?.props.actions as ReactNode;
        const printBtn = elements(actions).find((n) => n.type === 'button' && n.props.children === 'Print');
        assert.ok(printBtn && printBtn.props.disabled === false, `${fallbackJobId} should restore enabled Print`);
        assert.equal(elements(actions).find((n) => n.type === 'button' && n.props.children === 'Download PDF'), undefined);

        const bar = nodes.find((n) => n.type === ContractBar);
        assert.ok(bar);
        assert.equal(bar.props.contractKeep, null, `${fallbackJobId} must hide Keep contract controls`);
        const barTree = await flushRenders(bFrame, () => WiredContractBar(bar.props as Parameters<typeof ContractBar>[0]));
        const recordBtn = elements(barTree).find((n) => n.type === 'button' && n.props.children === 'Record signed');
        assert.ok(recordBtn && recordBtn.props.disabled === false, `${fallbackJobId} must keep Record signed enabled`);
      } finally {
        fFrame.unmount();
        bFrame.unmount();
      }
    }

    // Recording a signing on the mixed job opens the Draw issue gate cleanly!
    const drawId = 'draw-mixed-1';
    const draft = run('draws.create_draft', {
      jobId: mixedJob,
      baseRevision: mixedAccept.revision,
      requestId: 'mixed-draft-1',
      drawId,
    }) as { revision: number };
    const book = run('draws.get_book', { jobId: mixedJob }) as {
      book?: { lines: Array<{ lineId?: string; id?: string; approvedCents?: number }> };
      data?: { book?: { lines: Array<{ lineId?: string; id?: string; approvedCents?: number }> } };
      lines?: Array<{ lineId?: string; id?: string; approvedCents?: number }>;
    };
    const mixedLines = book.data?.book?.lines ?? book.book?.lines ?? book.lines ?? [];
    const fixedLineId = mixedLines.find((l) => (l.lineId ?? l.id) !== firstLineId && (l.approvedCents ?? 0) > 0)!;
    const billed = run('draws.set_line_amount', {
      jobId: mixedJob,
      baseRevision: draft.revision,
      requestId: 'mixed-bill-1',
      drawId,
      lineId: fixedLineId.lineId ?? fixedLineId.id,
      currentCents: Math.min(1000, fixedLineId.approvedCents ?? 100),
    }) as { revision: number };
    const blockedIssue = runOperation(store, 'draws.issue_draw', {
      jobId: mixedJob,
      baseRevision: billed.revision,
      requestId: 'mixed-issue-pre',
      drawId,
    }, { kind: 'person' }, undefined, today);
    assert.equal(blockedIssue.ok, false);
    if (!blockedIssue.ok) assert.equal(blockedIssue.error.code, 'contract_not_signed');

    const mixedSigned = run('contract.record_signed', {
      jobId: mixedJob,
      baseRevision: billed.revision,
      requestId: 'mixed-sign-1',
      estimateRevision: mixedRev,
      packetDigest: mixedLock.packet.digest,
      signedBy: 'Synthetic Mixed Owner',
      signedOn: today(),
    }) as { revision: number };
    const issued = run('draws.issue_draw', {
      jobId: mixedJob,
      baseRevision: mixedSigned.revision,
      requestId: 'mixed-issue-1',
      drawId,
    }) as { revision: number };
    assert.ok(issued.revision > mixedSigned.revision, 'Draw issue gate opens after signing mixed job');

    // Transport failure on an eligible job MUST NOT silently fall back to PacketPreview or enable Record signed!
    const eligibleJob = 'synthetic-transport-fail';
    const eligRev = createEstimateJob(run, eligibleJob, 'Synthetic Eligible Owner', '203 Oak Ave');
    run('estimate.accept', { jobId: eligibleJob, estimateRevision: eligRev, requestId: 'elig-accept' });
    const baseFetch = installStoreFetch(store, today);
    Object.assign(globalThis, {
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith('/api/operations/paper.contract')) throw new Error('network down');
        return baseFetch(url, init);
      }) as typeof fetch,
    });
    const tFrame = hookFrame();
    const tbFrame = hookFrame();
    try {
      const tProps = previewProps(store, eligibleJob, []);
      const tTree = await flushRenders(tFrame, () => PreviewScreen(tProps));
      const tNodes = elements(tTree);
      assert.ok(!tNodes.some((n) => n.type === PacketPreview), 'transport failure must not fall back to PacketPreview');
      const tBar = tNodes.find((n) => n.type === ContractBar);
      assert.ok(tBar);
      const tBarTree = await flushRenders(tbFrame, () => WiredContractBar(tBar.props as Parameters<typeof ContractBar>[0]));
      const tRecordBtn = elements(tBarTree).find((n) => n.type === 'button' && n.props.children === 'Record signed');
      assert.ok(tRecordBtn && tRecordBtn.props.disabled === true, 'transport failure must keep Record signed disabled');
    } finally {
      tFrame.unmount();
      tbFrame.unmount();
    }
  } finally {
    Object.assign(globalThis, { fetch: originalFetch, window: originalWindow });
    rmSync(directory, { recursive: true, force: true });
  }
});

test('live unbound signing on kept-proposal acceptance shows signed PacketPreview, hides Keep/draft controls, and restores draft/Keep once voided', async () => {
  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as PreviewModule;
  const { PacketPreview } = await vite.ssrLoadModule('/src/ui/PacketPreview.tsx') as PacketPreviewModule;
  const { ContractPaperPreview } = await vite.ssrLoadModule('/src/documents/ContractPaperPreview.tsx') as ContractPreviewModule;
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as ContractBarModule;
  const { ContractBar: WiredContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx?wiring') as ContractBarModule;
  const directory = mkdtempSync(join(tmpdir(), 'projects-preview-contract-unbound-'));
  const frame = hookFrame();
  const barFrame = hookFrame();
  const browser = new EventTarget();
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;

  try {
    const store = createJobStore(directory);
    const today = () => '2026-12-03';
    const run = (name: string, input: Record<string, unknown> = {}) =>
      ok(runOperation(store, name, input, { kind: 'person' }, undefined, today));

    const settings = run('billing.get_settings') as { revision: number };
    run('billing.update_settings', {
      baseRevision: settings.revision,
      requestId: 'biz-ub',
      business: {
        name: syntheticContractBusiness.name,
        address: syntheticContractBusiness.address,
        phone: syntheticContractBusiness.phone,
        email: syntheticContractBusiness.email,
        website: syntheticContractBusiness.website,
        signerName: syntheticContractBusiness.signerName,
        signerTitle: syntheticContractBusiness.signerTitle,
        contractorRegistrationNumber: syntheticContractBusiness.contractorRegistrationNumber,
        contractorRegistrationExpirationDate: syntheticContractBusiness.contractorRegistrationExpirationDate,
        contractorBondOrDepositCents: syntheticContractBusiness.contractorBondOrDepositCents,
      },
    });
    const wording = run('documents.wording_status') as { revision: number };
    run('documents.load_wording', {
      baseRevision: wording.revision,
      requestId: 'wording-ub',
      pack: fullWordingPack(),
    });
    loadSyntheticNoticeForm(run);

    const jobId = 'synthetic-unbound-ui';
    const rev = createEstimateJob(run, jobId, 'Synthetic Unbound Family', '300 Elm Street');
    const accept = run('estimate.accept', { jobId, estimateRevision: rev, requestId: 'ub-accept' }) as { revision: number };
    const digest = (run('estimate.lock_status', { jobId }) as { packet: { digest: string } }).packet.digest;
    const signed = run('contract.record_signed', {
      jobId,
      baseRevision: accept.revision,
      requestId: 'ub-sign',
      estimateRevision: rev,
      packetDigest: digest,
      signedBy: 'Synthetic Prior Signer',
      signedOn: today(),
    }) as { revision: number };

    const calledOps: string[] = [];
    const props = previewProps(store, jobId, []);
    Object.assign(globalThis, {
      window: Object.assign(browser, { atob: globalThis.atob, btoa: globalThis.btoa, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }),
      fetch: installStoreFetch(store, today, calledOps),
    });

    const tree = await flushRenders(frame, () => PreviewScreen(props));
    const nodes = elements(tree);
    assert.ok(nodes.some((n) => n.type === PacketPreview), 'live unbound signing should display PacketPreview of what was signed');
    assert.ok(!nodes.some((n) => n.type === ContractPaperPreview), 'live unbound signing must not render DRAFT ContractPaperPreview');
    assert.ok(!calledOps.includes('paper.contract'), 'live unbound signing should not fetch draft paper.contract');
    const actions = nodes.find((n) => n.props.actions)?.props.actions as ReactNode;
    assert.ok(elements(actions).some((n) => n.type === 'button' && n.props.children === 'Print'));
    assert.equal(elements(actions).find((n) => n.type === 'button' && n.props.children === 'Download PDF'), undefined);

    const bar = nodes.find((n) => n.type === ContractBar);
    assert.ok(bar);
    assert.equal(bar.props.contractKeep, null, 'Keep controls must be hidden on live unbound signing');
    const barTree = await flushRenders(barFrame, () => WiredContractBar(bar.props as Parameters<typeof ContractBar>[0]));
    const barHtml = renderToStaticMarkup(barTree);
    assert.match(barHtml, /Signed by Synthetic Prior Signer/);
    assert.doesNotMatch(barHtml, /Keep contract|Project name/);
    assert.match(barHtml, /Attach signed copy/);
    assert.match(barHtml, /Void signing/);

    // Once that unbound signing is voided, refocus restores the eligible composed draft + Keep controls cleanly.
    run('contract.void_signing', {
      jobId,
      baseRevision: signed.revision,
      requestId: 'ub-void',
      reason: 'Void unbound signing to keep composed contract',
    });
    browser.dispatchEvent(new Event('focus'));
    const afterVoidTree = await flushRenders(frame, () => PreviewScreen(props), 8);
    const afterVoidNodes = elements(afterVoidTree);
    assert.ok(afterVoidNodes.some((n) => n.type === ContractPaperPreview), 'after voiding unbound signing, composed draft returns');
    const afterVoidBar = afterVoidNodes.find((n) => n.type === ContractBar);
    assert.ok(afterVoidBar && afterVoidBar.props.contractKeep !== null, 'Keep controls return once unbound signing is voided');
  } finally {
    frame.unmount();
    barFrame.unmount();
    Object.assign(globalThis, { fetch: originalFetch, window: originalWindow });
    rmSync(directory, { recursive: true, force: true });
  }
});

test('same-revision reacceptance under a different packet while Record signed is open stops stale submit, preserves draft, refreshes Preview on Close, and signs the newer kept contract', async () => {
  const { PreviewScreen } = await vite.ssrLoadModule('/src/ui/PreviewScreen.tsx?wiring') as PreviewModule;
  const { ContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx') as ContractBarModule;
  const { ContractBar: WiredContractBar } = await vite.ssrLoadModule('/src/ui/ContractBar.tsx?wiring') as ContractBarModule;
  const { RecordSignedDialog } = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx') as typeof import('./RecordSignedDialog.tsx');
  const { RecordSignedDialog: WiredDialog, RecordSignedForm } = await vite.ssrLoadModule('/src/ui/RecordSignedDialog.tsx?wiring') as typeof import('./RecordSignedDialog.tsx');
  const directory = mkdtempSync(join(tmpdir(), 'projects-preview-contract-samerev-ui-'));
  const pFrame = hookFrame();
  const bFrame = hookFrame();
  let dFrame = hookFrame();
  let dialogMounted = false;
  const browser = new EventTarget();
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;

  try {
    const store = createJobStore(directory);
    const today = () => '2026-12-03';
    const run = (name: string, input: Record<string, unknown> = {}) =>
      ok(runOperation(store, name, input, { kind: 'person' }, undefined, today));

    const settings = run('billing.get_settings') as { revision: number };
    run('billing.update_settings', {
      baseRevision: settings.revision,
      requestId: 'biz-sr',
      business: {
        name: syntheticContractBusiness.name,
        address: syntheticContractBusiness.address,
        phone: syntheticContractBusiness.phone,
        email: syntheticContractBusiness.email,
        website: syntheticContractBusiness.website,
        signerName: syntheticContractBusiness.signerName,
        signerTitle: syntheticContractBusiness.signerTitle,
        contractorRegistrationNumber: syntheticContractBusiness.contractorRegistrationNumber,
        contractorRegistrationExpirationDate: syntheticContractBusiness.contractorRegistrationExpirationDate,
        contractorBondOrDepositCents: syntheticContractBusiness.contractorBondOrDepositCents,
      },
    });
    const wording = run('documents.wording_status') as { revision: number };
    run('documents.load_wording', {
      baseRevision: wording.revision,
      requestId: 'wording-sr-1',
      pack: fullWordingPack(),
    });
    loadSyntheticNoticeForm(run);

    const jobId = 'synthetic-samerev-dialog';
    const rev = createEstimateJob(run, jobId, 'Synthetic Reaccept Owner', '400 Spruce Lane');
    const accept1 = run('estimate.accept', { jobId, estimateRevision: rev, requestId: 'sr-accept-1' }) as { revision: number };
    const digest1 = (run('estimate.lock_status', { jobId }) as { packet: { digest: string } }).packet.digest;
    const keep1 = run('contract.keep_paper', {
      jobId,
      baseRevision: accept1.revision,
      requestId: 'sr-keep-1',
      estimateRevision: rev,
      packetDigest: digest1,
      projectName: 'Spruce Contract V1',
    }) as { revision: number; data: { paper: { sha256: string } } };

    const props = previewProps(store, jobId, []);
    Object.assign(globalThis, {
      window: Object.assign(browser, { atob: globalThis.atob, btoa: globalThis.btoa, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout }),
      fetch: installStoreFetch(store, today),
    });

    // 1. Render Preview + ContractBar for V1 and open Record signed dialog.
    const renderAll = async (passes = 6) => {
      let pTree = await flushRenders(pFrame, () => PreviewScreen(props), passes);
      let barEl = elements(pTree).find((n) => n.type === ContractBar)!;
      let bTree = await flushRenders(bFrame, () => WiredContractBar(barEl.props as Parameters<typeof ContractBar>[0]), passes);
      const dlgEl = elements(bTree).find((n) => n.type === RecordSignedDialog);
      if (!dlgEl && dialogMounted) {
        dFrame.unmount();
        dFrame = hookFrame();
        dialogMounted = false;
      }
      if (dlgEl) dialogMounted = true;
      let dTree = dlgEl ? await flushRenders(dFrame, () => WiredDialog(dlgEl.props as Parameters<typeof RecordSignedDialog>[0]), passes) : null;
      return { pTree, barEl, bTree, dlgEl, dTree };
    };

    const initial = await renderAll();
    const openBtn = elements(initial.bTree).find((n) => n.type === 'button' && n.props.children === 'Record signed');
    assert.ok(openBtn && openBtn.props.disabled === false);
    (openBtn.props.onClick as () => void)();
    const opened = await renderAll();
    assert.ok(opened.dTree, 'RecordSignedDialog should open for V1');
    const formV1 = elements(opened.dTree).find((n) => n.type === RecordSignedForm)!;
    const dispatchV1 = formV1.props.dispatch as (event: unknown) => void;
    dispatchV1({ type: 'field', name: 'signedBy', value: 'Synthetic Reaccept Owner' });
    dispatchV1({ type: 'field', name: 'signedOn', value: today() });
    const typed = await renderAll(3);
    const typedForm = elements(typed.dTree!).find((n) => n.type === RecordSignedForm)!;
    const typedState = typedForm.props.state as { requestId: string; draft: { signedBy: string; signedOn: string } };
    assert.equal(typedState.draft.signedBy, 'Synthetic Reaccept Owner');

    // 2. While the dialog stays open, reaccept the SAME estimateRevision under a DIFFERENT packetDigest & keep V2!
    run('estimate.unlock', { jobId, baseRevision: keep1.revision, requestId: 'sr-unlock', reason: 'Update terms' });
    const w2 = run('documents.wording_status') as { revision: number };
    run('documents.load_wording', {
      baseRevision: w2.revision,
      requestId: 'wording-sr-2',
      pack: {
        ...fullWordingPack(),
        papers: {
          ...fullWordingPack().papers,
          'contract.terms': { body: 'Updated synthetic contract terms for V2 same-revision reacceptance.' },
        },
      },
    });
    loadSyntheticNoticeForm(run);
    const accept2 = run('estimate.accept', { jobId, estimateRevision: rev, requestId: 'sr-accept-2' }) as { revision: number };
    const digest2 = (run('estimate.lock_status', { jobId }) as { packet: { digest: string } }).packet.digest;
    assert.notEqual(digest2, digest1);
    const keep2 = run('contract.keep_paper', {
      jobId,
      baseRevision: accept2.revision,
      requestId: 'sr-keep-2',
      estimateRevision: rev,
      packetDigest: digest2,
      projectName: 'Spruce Contract V2',
    }) as { revision: number; data: { paper: { sha256: string } } };

    // 3. Submit from the open V1 dialog -> MUST be refused, stop dialog, preserve typed values, and write NOTHING to V2!
    (typedForm.props.onWrite as (event: { type: 'submit' }) => void)({ type: 'submit' });
    const afterStaleSubmit = await renderAll(6);
    const stoppedForm = elements(afterStaleSubmit.dTree!).find((n) => n.type === RecordSignedForm)!;
    const stoppedView = recordSignedView(stoppedForm.props.state as Parameters<typeof recordSignedView>[0]);
    assert.equal(stoppedView.stopped, true, 'outdated submit must stop the dialog');
    assert.equal(stoppedView.submit, null, 'stopped dialog must not allow submit');
    assert.equal(stoppedView.dismiss, 'Close');
    const standingAfterStale = run('contract.read', { jobId }) as { data: { status: string; signings: unknown[] } };
    assert.equal(standingAfterStale.data.status, 'not_signed', 'stale submit must not record against V2');
    assert.equal(standingAfterStale.data.signings.length, 0);

    // 4. Close the stopped dialog WITHOUT manually refocusing window -> Preview must refresh automatically to V2!
    (stoppedForm.props.onClose as () => void)();
    const afterClose = await renderAll(8);
    assert.equal(afterClose.dlgEl, undefined, 'dialog should be closed');
    const refreshedPaper = afterClose.barEl.props.paper as { packetDigest: string; contractPaperSha256?: string };
    assert.equal(refreshedPaper.packetDigest, digest2, 'closing stopped dialog must refresh Preview to V2 packetDigest');
    assert.equal(refreshedPaper.contractPaperSha256, keep2.data.paper.sha256, 'closing stopped dialog must refresh Preview to V2 kept SHA');

    // 5. Reopen Record signed -> preserved typed values return on fresh V2 acceptance + fresh requestId, and submit succeeds!
    const reopenBtn = elements(afterClose.bTree).find((n) => n.type === 'button' && n.props.children === 'Record signed');
    assert.ok(reopenBtn && reopenBtn.props.disabled === false);
    (reopenBtn.props.onClick as () => void)();
    const reopened = await renderAll(8);
    const formV2 = elements(reopened.dTree!).find((n) => n.type === RecordSignedForm)!;
    const stateV2 = formV2.props.state as {
      requestId: string;
      draft: { signedBy: string; signedOn: string };
      acceptance: { packetDigest: string; contractPaperSha256?: string; projectName?: string };
    };
    assert.equal(stateV2.draft.signedBy, 'Synthetic Reaccept Owner', 'typed signer preserved');
    assert.equal(stateV2.draft.signedOn, today(), 'typed signing date preserved');
    assert.notEqual(stateV2.requestId, typedState.requestId, 'fresh requestId on reopen');
    assert.equal(stateV2.acceptance.packetDigest, digest2);
    assert.equal(stateV2.acceptance.contractPaperSha256, keep2.data.paper.sha256);
    assert.equal(stateV2.acceptance.projectName, 'Spruce Contract V2');

    (formV2.props.onWrite as (event: { type: 'submit' }) => void)({ type: 'submit' });
    await renderAll(8);
    const finalStanding = run('contract.read', { jobId }) as {
      data: { status: string; signings: Array<{ packetDigest: string; contractPaper?: { sha256: string } }> };
    };
    assert.equal(finalStanding.data.status, 'signed_copy_pending');
    assert.equal(finalStanding.data.signings.length, 1);
    assert.equal(finalStanding.data.signings[0]!.packetDigest, digest2);
    assert.equal(finalStanding.data.signings[0]!.contractPaper?.sha256, keep2.data.paper.sha256);
  } finally {
    pFrame.unmount();
    bFrame.unmount();
    dFrame.unmount();
    Object.assign(globalThis, { fetch: originalFetch, window: originalWindow });
    rmSync(directory, { recursive: true, force: true });
  }
});
