import { framePaper, gray, type PaperCommand } from './paper-frame.ts';
import type { PaperDescription } from './paper.ts';

const color = (shade: number) => `rgb(${shade}, ${shade}, ${shade})`;

function PaperElement({ command, logoUrl }: { command: PaperCommand; logoUrl: string | null }) {
  const { x, y } = command;
  switch (command.kind) {
    case 'text': return (
      <text x={x} y={y} fontSize={command.size} textAnchor={command.right ? 'end' : command.center ? 'middle' : 'start'}
        className={command.face === 'script' ? 'paper-script' : undefined}
        fontWeight={command.face === 'bold' ? 700 : 400} fontStyle={command.face === 'italic' ? 'italic' : undefined} fill={color(gray[command.ink])}
        transform={command.angle ? `rotate(${-command.angle} ${x} ${y})` : undefined}
        aria-hidden={command.ink === 'mark' ? true : undefined}>
        {command.value}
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
