/**
 * The MCP server's stdio transport. It speaks the same newline-delimited JSON-RPC as the SDK's StdioServerTransport,
 * with one difference: a message over the size limit is refused, not fatal.
 *
 * The SDK transport (1.32.2) buffers stdin up to `maxBufferSize` (10 MiB by default) and, when one message passes it,
 * reports an error and closes the session, so the caller never gets an answer. Here the limit applies per message: an
 * oversize message is skipped as it streams in, without being kept, and the request it carried is answered with a
 * JSON-RPC error. Later messages on the same session are read as normal.
 */
import process from 'node:process';
import type { Readable, Writable } from 'node:stream';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/** JSON-RPC "Invalid Request". */
const invalidRequest = -32600;
/** The end of a skipped message kept to find its request id. SDK clients write the id last. */
const tailBytes = 512;

/** The request id at the end of a serialized JSON-RPC request, such as `..."id":7}`. Null when it cannot be found. */
export function trailingRequestId(tail: string): string | number | null {
  const match = /"id"\s*:\s*(-?\d+|"(?:[^"\\]|\\.)*")\s*\}\s*$/.exec(tail);
  if (!match) return null;
  const raw = match[1]!;
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return null;
    }
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/** A check of one message's raw text: null to read it as normal, or a refusal with an optional reply. */
export type LineCheck = (line: string) => { reason: string; reply: JSONRPCMessage | null } | null;

export class LimitedStdioServerTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private chunks: Buffer[] = [];
  private size = 0;
  /** True while the rest of an oversize message is being skipped. */
  private skipping = false;
  private skippedTail: Buffer = Buffer.alloc(0);
  private started = false;
  readonly maxMessageBytes: number;
  private readonly stdin: Readable;
  private readonly stdout: Writable;

  /** Checks each message's raw text before it is parsed. A refusal is not delivered; its reply, if any, is sent. */
  private readonly checkLine?: LineCheck;

  constructor(maxMessageBytes: number, stdin: Readable = process.stdin, stdout: Writable = process.stdout, checkLine?: LineCheck) {
    this.maxMessageBytes = maxMessageBytes;
    this.checkLine = checkLine;
    this.stdin = stdin;
    this.stdout = stdout;
  }

  private readonly ondata = (chunk: Buffer) => {
    let rest = chunk;
    while (rest.length > 0) {
      const newline = rest.indexOf(0x0a);
      const piece = newline === -1 ? rest : rest.subarray(0, newline);
      if (this.skipping) {
        this.skippedTail = Buffer.concat([this.skippedTail, piece]).subarray(-tailBytes);
      } else if (this.size + piece.length > this.maxMessageBytes) {
        // Over the limit: keep only the end, where the request id is, and drop the rest as it arrives.
        let tail = Buffer.alloc(0);
        for (const part of [...this.chunks, piece]) tail = Buffer.concat([tail, part.subarray(-tailBytes)]).subarray(-tailBytes);
        this.skippedTail = tail;
        this.chunks = [];
        this.size = 0;
        this.skipping = true;
      } else {
        this.chunks.push(piece);
        this.size += piece.length;
      }
      if (newline === -1) return;
      rest = rest.subarray(newline + 1);
      this.endMessage();
    }
  };

  private readonly onstreamerror = (error: Error) => {
    this.onerror?.(error);
  };

  private endMessage() {
    if (this.skipping) {
      const id = trailingRequestId(this.skippedTail.toString('utf8'));
      this.skipping = false;
      this.skippedTail = Buffer.alloc(0);
      const message = `The message is over this MCP server's ${this.maxMessageBytes}-byte limit, so it was not read and nothing was run. A document may be at most 8 MB (8,388,608 bytes).`;
      this.onerror?.(new Error(message));
      if (id !== null) void this.send({ jsonrpc: '2.0', id, error: { code: invalidRequest, message } });
      return;
    }
    const line = Buffer.concat(this.chunks).toString('utf8').replace(/\r$/, '');
    this.chunks = [];
    this.size = 0;
    if (line.trim() === '') return;
    // Checked as text before parsing: a message the check refuses is answered by the check and never runs.
    const refusal = this.checkLine?.(line);
    if (refusal) {
      this.onerror?.(new Error(refusal.reason));
      if (refusal.reply) void this.send(refusal.reply);
      return;
    }
    let message: JSONRPCMessage;
    try {
      message = deserializeMessage(line);
    } catch (error) {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    this.onmessage?.(message);
  }

  async start() {
    if (this.started) throw new Error('LimitedStdioServerTransport already started.');
    this.started = true;
    this.stdin.on('data', this.ondata);
    this.stdin.on('error', this.onstreamerror);
  }

  async close() {
    this.stdin.off('data', this.ondata);
    this.stdin.off('error', this.onstreamerror);
    if (this.stdin.listenerCount('data') === 0) this.stdin.pause();
    this.chunks = [];
    this.size = 0;
    this.skipping = false;
    this.skippedTail = Buffer.alloc(0);
    this.onclose?.();
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve) => {
      if (this.stdout.write(serializeMessage(message))) resolve();
      else this.stdout.once('drain', resolve);
    });
  }
}
