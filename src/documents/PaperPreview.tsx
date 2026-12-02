import { useEffect, useState } from 'react';
import { loadPreviewHan } from './browser-paper-font.ts';
import { paperHanFamily } from './invoice-text.ts';
import { framePaper, gray, type PaperCommand } from './paper-frame.ts';
import type { PaperDescription } from './paper.ts';

const color = (shade: number) => `rgb(${shade}, ${shade}, ${shade})`;

function PaperElement({ command, logoUrl }: { command: PaperCommand; logoUrl: string | null }) {
  const { x, y } = command;
  switch (command.kind) {
    case 'text': return (
      <text x={x} y={y} fontSize={command.size} textAnchor={command.runs ? 'start' : command.right ? 'end' : command.center ? 'middle' : 'start'}
        className={command.face === 'script' ? 'paper-script' : undefined}
        fontWeight={command.face === 'bold' ? 700 : 400} fontStyle={command.face === 'italic' ? 'italic' : undefined} fill={color(gray[command.ink])}
        transform={command.angle ? `rotate(${-command.angle} ${x} ${y})` : undefined}
        aria-hidden={command.ink === 'mark' ? true : undefined}>
        {command.runs ? command.runs.map((run) =>
          <tspan key={run.x} x={run.x} xmlSpace="preserve" textLength={run.width} lengthAdjust="spacingAndGlyphs"
            fontFamily={run.han ? paperHanFamily : undefined}>{run.value}</tspan>) : command.value}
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

export function PaperPreview({ paper, logoUrl }: { paper: PaperDescription; logoUrl: string | null }) {
  const { width, height, pages } = framePaper(paper);
  const usesHan = pages.some((commands) => commands.some((command) => command.kind === 'text' && command.runs));
  const [han, setHan] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => {
    if (!usesHan) return;
    let active = true;
    void loadPreviewHan().then(() => { if (active) setHan('ready'); }, () => { if (active) setHan('failed'); });
    return () => { active = false; };
  }, [usesHan]);
  if (usesHan && han === 'loading') return <p className="page-state" role="status">Loading invoice…</p>;
  if (usesHan && han === 'failed') return <p role="alert" className="billing-error">The invoice preview typeface could not be loaded. The PDF is available to download.</p>;
  return (
    <div className="paper-preview">
      {pages.map((commands, index) => (
        <svg key={index} viewBox={`0 0 ${width} ${height}`} role="group"
          aria-label={`${paper.title}, page ${index + 1} of ${pages.length}`}>
          <rect width={width} height={height} fill="white" />
          {commands.map((command, order) => <PaperElement key={order} command={command} logoUrl={logoUrl} />)}
        </svg>
      ))}
    </div>
  );
}
