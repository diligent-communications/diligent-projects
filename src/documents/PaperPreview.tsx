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
  }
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
