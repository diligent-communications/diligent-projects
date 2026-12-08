import { useEffect, useState, type ReactNode } from 'react';
import { loadPreviewFallbackFont } from './browser-paper-font.ts';
import { framePaper, gray, paperFallbackFaces, type PaperCommand } from './paper-frame.ts';
import { paperFallbackFonts, type PaperFallbackFont, type PaperTextMode } from './paper-text.ts';
import type { PaperDescription } from './paper.ts';

const color = (shade: number) => `rgb(${shade}, ${shade}, ${shade})`;

function PaperElement({ command, logoUrl }: { command: PaperCommand; logoUrl: string | null }) {
  const { x, y } = command;
  switch (command.kind) {
    case 'text': return (
      <text x={x} y={y} fontSize={command.size}
        textAnchor={command.runs ? 'start' : command.right ? 'end' : command.center ? 'middle' : 'start'}
        className={command.face === 'script' ? 'paper-script' : undefined}
        fontFamily={command.face === 'serif' ? "Times, 'Times New Roman', Georgia, serif" : undefined}
        fontWeight={command.face === 'bold' ? 700 : 400} fontStyle={command.face === 'italic' ? 'italic' : undefined} fill={color(gray[command.ink])}
        transform={command.angle ? `rotate(${-command.angle} ${x} ${y})` : undefined}
        aria-hidden={command.ink === 'mark' ? true : undefined}>
        {command.runs ? command.runs.map((run) =>
          <tspan key={run.x} x={run.x} xmlSpace="preserve" textLength={run.width} lengthAdjust="spacingAndGlyphs"
            fontFamily={run.font ? paperFallbackFonts[run.font].family : undefined}
            fontStyle={run.font ? 'normal' : undefined}>{run.value}</tspan>) : command.value}
      </text>
    );
    case 'rule': return <line x1={x} y1={y} x2={x + command.width} y2={y} stroke={color(gray[command.ink ?? 'dark'])} strokeWidth={command.weight ?? 0.5} />;
    case 'fill':
    case 'box': return <rect x={x} y={y} width={command.width} height={command.height} strokeWidth={0.5}
      fill={command.kind === 'fill' ? color(gray[command.ink ?? 'band']) : 'none'}
      stroke={command.kind === 'box' ? color(gray[command.ink ?? 'dark']) : 'none'} />;
    case 'logo': return logoUrl ? <image x={x} y={y} width={command.width} height={command.height} href={logoUrl}
      aria-label="Business logo" /> : null;
    case 'form': return <ApprovedFormPage command={command} />;
    case 'original-page': return <OriginalTemplatePage command={command} />;
  }
}

/**
 * The screen cannot execute arbitrary imported PDF page streams, and it must not flatten or retype the original
 * agreement. Show clearly labeled working-preview metadata without claiming unproved PDF correspondence or fidelity.
 */
function OriginalTemplatePage({ command }: { command: Extract<PaperCommand, { kind: 'original-page' }> }) {
  const center = command.x + command.width / 2;
  const top = command.y + (command.summary?.length ? 160 : 280);
  const serif = "Times, 'Times New Roman', Georgia, serif";
  const summary = command.summary ?? [];
  const blanks = command.signingBlanks ?? [];
  return (
    <g>
      <rect x={command.x + 54} y={command.y + 54} width={command.width - 108} height={command.height - 108}
        fill="none" stroke={color(gray.rule)} strokeWidth={0.75} strokeDasharray="4 3" />
      <text x={center} y={top} textAnchor="middle" fontSize={20} fontFamily={serif} fill={color(gray.dark)}>{command.title}</text>
      <text x={center} y={top + 22} textAnchor="middle" fontSize={10} fill={color(gray.muted)}>
        {`Working preview page ${command.pageNumber} of ${command.pageCount} · template ${command.templateSha256.slice(0, 12)} · binding ${command.bindingDigest.slice(0, 12)} · PDF ${command.renderedPdfSha256.slice(0, 12)}`}
      </text>
      <text x={center} y={top + 48} textAnchor="middle" fontSize={10} fill={color(gray.dark)}>
        {command.pdfVerification === 'verified_working_preview'
          ? `Verified working preview — checked against filled DOCX${command.receiptDigest ? ` (receipt ${command.receiptDigest.slice(0, 12)})` : ''}; not eligible for Keep or signing.`
          : 'Unverified working preview — correspondence to the filled DOCX is not verified; not eligible for Keep or signing.'}
      </text>
      {summary.map((row, index) => (
        <text key={row.label} x={center} y={top + 78 + index * 18} textAnchor="middle" fontSize={10} fill={color(gray.dark)}>
          <tspan fill={color(gray.muted)}>{`${row.label}: `}</tspan>{row.value}
        </text>
      ))}
      {blanks.length > 0 && (
        <text x={center} y={top + 96 + summary.length * 18} textAnchor="middle" fontSize={9.5} fill={color(gray.muted)}>
          {`Signing blanks reserved (${blanks.length} signature/initials places).`}
        </text>
      )}
    </g>
  );
}

/**
 * The screen cannot draw the agency's original PDF page, and it must not be retyped. Show what the PDF carries on this
 * page: which original it is and the values filled into its designated fields.
 */
function ApprovedFormPage({ command }: { command: Extract<PaperCommand, { kind: 'form' }> }) {
  const center = command.x + command.width / 2;
  const top = command.y + 250;
  const serif = "Times, 'Times New Roman', Georgia, serif";
  const filled = command.fields.filter((field) => field.value);
  return (
    <g>
      <rect x={command.x + 54} y={command.y + 54} width={command.width - 108} height={command.height - 108}
        fill="none" stroke={color(gray.rule)} strokeWidth={0.75} strokeDasharray="4 3" />
      <text x={center} y={top} textAnchor="middle" fontSize={20} fontFamily={serif} fill={color(gray.dark)}>Notice to Customer</text>
      <text x={center} y={top + 22} textAnchor="middle" fontSize={10} fill={color(gray.muted)}>
        {`Washington L&I form ${command.form} (${command.revision})`}
      </text>
      <text x={center} y={top + 52} textAnchor="middle" fontSize={10} fill={color(gray.dark)}>
        The original agency page prints here in the PDF, unchanged, with these fields filled in:
      </text>
      {filled.map((field, index) => (
        <text key={field.name} x={center} y={top + 78 + index * 16} textAnchor="middle" fontSize={10} fill={color(gray.dark)}>
          <tspan fill={color(gray.muted)}>{`${field.name}: `}</tspan>{field.value}
        </text>
      ))}
      <text x={center} y={top + 94 + filled.length * 16} textAnchor="middle" fontSize={10} fill={color(gray.muted)}>
        The customer signs and dates the original page at signing.
      </text>
    </g>
  );
}

function FallbackPreview({ faces, children }: { faces: PaperFallbackFont[]; children: ReactNode }) {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => {
    let active = true;
    void Promise.all(faces.map(loadPreviewFallbackFont)).then(
      () => { if (active) setState('ready'); },
      () => { if (active) setState('failed'); },
    );
    return () => { active = false; };
  }, [faces]);
  if (state === 'loading') return <p role="status">Loading paper typefaces…</p>;
  if (state === 'failed') return <p role="alert">The paper typefaces could not be loaded.</p>;
  return children;
}

export function FramedPaperPreview({
  title,
  framed,
  logoUrl,
  textMode,
}: {
  title: string;
  framed: { width: number; height: number; pages: PaperCommand[][] };
  logoUrl: string | null;
  textMode?: PaperTextMode;
}) {
  const { width, height, pages } = framed;
  const content = (
    <div className="paper-preview">
      {pages.map((commands, index) => (
        <svg key={index} viewBox={`0 0 ${width} ${height}`} role="group"
          aria-label={`${title}, page ${index + 1} of ${pages.length}`}>
          <rect width={width} height={height} fill="white" />
          {commands.map((command, order) => <PaperElement key={order} command={command} logoUrl={logoUrl} />)}
        </svg>
      ))}
    </div>
  );
  if (!textMode) return content;
  const faces = paperFallbackFaces(pages).sort();
  return faces.length ? <FallbackPreview key={faces.join(',')} faces={faces}>{content}</FallbackPreview> : content;
}

export function PaperPreview({ paper, logoUrl, textMode }: { paper: PaperDescription; logoUrl: string | null; textMode?: PaperTextMode }) {
  return <FramedPaperPreview title={paper.title} framed={framePaper(paper, textMode)} logoUrl={logoUrl} textMode={textMode} />;
}
