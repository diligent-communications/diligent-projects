import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import './model.js';

const { createRehearsal } = globalThis.BidRehearsal;

export function terminalLine(mode, rehearsal = createRehearsal()) {
  const tools = new Map(rehearsal.names.map((name) => [name.replace('.', '_'), name]));

  async function cli(line) {
    const separator = line.search(/\s/);
    const operation = separator === -1 ? line : line.slice(0, separator);
    let args = {};
    try {
      const text = separator === -1 ? '' : line.slice(separator).trim();
      if (text) args = JSON.parse(text);
    } catch {
      return { ok: false, code: 'invalid_json', message: 'Enter an operation followed by a JSON object.' };
    }
    return rehearsal.call(operation, args);
  }

  async function mcp(line) {
    const error = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return error(null, -32700, 'Invalid JSON');
    }
    if (request?.jsonrpc !== '2.0' || !['string', 'number'].includes(typeof request.id)) {
      return error(null, -32600, 'Use a JSON-RPC request with an ID.');
    }
    const { id, method, params } = request;
    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0', id,
        result: { tools: Array.from(tools.keys(), (name) => ({ name, inputSchema: { type: 'object' } })) },
      };
    }
    if (method !== 'tools/call') return error(id, -32601, 'Use tools/list or tools/call.');
    const operation = tools.get(params?.name);
    if (!operation) return error(id, -32602, 'Unknown rehearsal tool.');
    const answer = await rehearsal.call(operation, params.arguments);
    return {
      jsonrpc: '2.0', id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(answer) }],
        structuredContent: answer,
        isError: !answer.ok,
      },
    };
  }

  return (input) => {
    const line = input.trim();
    return mode === 'mcp' || (mode === 'mixed' && line.startsWith('{')) ? mcp(line) : cli(line);
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  if (!['cli', 'mcp', 'mixed'].includes(mode)) {
    console.error('Usage: node rehearse.mjs cli|mcp|mixed  (one operation per line on stdin)');
    process.exitCode = 2;
  } else {
    const dispatch = terminalLine(mode);
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of input) {
      if (line.trim()) console.log(JSON.stringify(await dispatch(line)));
    }
  }
}
