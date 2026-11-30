/**
 * The Projects MCP server: every Estimate catalog operation as an MCP tool, over stdio.
 *
 *   npm run --silent mcp -- [--api http://127.0.0.1:5199] [--actor-label "Estimating agent"]
 *
 * Tools are made from the operation catalog with nothing added. Each call goes to the local API's
 * `POST /api/operations/<name>`, recorded as an agent. Standard output carries the protocol only.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { refusedJsonNumber, refusedJsonNumberMessage } from '../src/jobs/limits.ts';
import { jsonSchema, operations, type OperationAnswer } from '../server/operations.ts';
import type { Actor } from '../src/jobs/revision.ts';
import { agentActor, apiAddress, callOperation } from './client.ts';
import { LimitedStdioServerTransport, type LineCheck } from './mcp-stdio.ts';

/** JSON-RPC "Invalid params". */
const invalidParams = -32602;

/**
 * The largest MCP message, either way, that carries an 8 MB document: 8,388,608 bytes are 11,184,812 base64
 * characters, plus the JSON around them. The server reads requests up to this size, and a `document.read` answer of
 * an 8 MB file is about 11.2 MB on one line, so an MCP client must accept messages this large too. The SDK's
 * StdioClientTransport defaults to 10 MiB; pass `maxBufferSize: mcpStdioMessageLimit`.
 */
export const mcpStdioMessageLimit = 16 * 1024 * 1024;

/** Answers whose JSON text is longer than this are sent once, as text, instead of also as `structuredContent`. */
export const structuredContentLimit = 1024 * 1024;

/** The tool list: one tool per catalog operation, with the operation's own input schema. */
export function toolList() {
  return operations.map((operation) => ({
    name: operation.tool,
    title: operation.title,
    description: `${operation.description} (Catalog operation ${operation.name}; CLI: projects ${operation.name}.)`,
    inputSchema: jsonSchema(operation.input) as { type: 'object'; properties?: Record<string, object>; required?: string[] },
    annotations: {
      title: operation.title,
      readOnlyHint: operation.access === 'read',
      destructiveHint: operation.name === 'document.remove',
      idempotentHint: operation.access === 'read' || operation.revisioned || operation.name === 'job.create',
      openWorldHint: false,
    },
  }));
}

/**
 * A tool answer: the operation's JSON answer as text, and the same answer as `structuredContent` when it is small.
 * A large answer, such as `document.read` of a big file, is sent only once, so its base64 is not doubled on the wire.
 */
export function toolResult(answer: OperationAnswer) {
  const text = JSON.stringify(answer);
  const result: { content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown>; isError: boolean } = {
    content: [{ type: 'text' as const, text }],
    isError: !answer.ok,
  };
  if (text.length <= structuredContentLimit) result.structuredContent = answer as unknown as Record<string, unknown>;
  return result;
}

/**
 * The shared raw-number check on one MCP message, before it is parsed. A `tools/call` holding a number that is not a
 * plain whole number, such as `1e-400` or `2.0000000000000001`, is answered with the operation's `invalid_input`
 * refusal and never runs; any other request with such a number gets JSON-RPC error -32602.
 */
export const checkMcpLine: LineCheck = (line) => {
  const number = refusedJsonNumber(line);
  if (number === null) return null;
  const reason = refusedJsonNumberMessage(number);
  type Envelope = { id?: unknown; method?: unknown; params?: { name?: unknown } } | null;
  let parsed: Envelope;
  try {
    // Read only to address the reply: nothing in this message runs.
    parsed = JSON.parse(line) as Envelope;
  } catch {
    return { reason, reply: null };
  }
  const id = parsed?.id;
  if (typeof id !== 'string' && !(typeof id === 'number' && Number.isSafeInteger(id))) return { reason, reply: null };
  const toolName = parsed?.method === 'tools/call' ? parsed.params?.name : undefined;
  const tool = toolName === undefined ? undefined : operations.find((item) => item.tool === toolName);
  if (tool) {
    const result = toolResult({ ok: false, operation: tool.name, error: { code: 'invalid_input', message: reason } });
    return { reason, reply: { jsonrpc: '2.0', id, result } as JSONRPCMessage };
  }
  return { reason, reply: { jsonrpc: '2.0', id, error: { code: invalidParams, message: reason } } };
};

export function createMcpServer(api: string, actor: Actor) {
  const server = new Server({ name: 'diligent-projects', version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList() }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const operation = operations.find((item) => item.tool === request.params.name);
    if (!operation) {
      return toolResult({ ok: false, operation: request.params.name, error: { code: 'unknown_operation', message: `There is no tool named ${request.params.name}.` } });
    }
    const answer = await callOperation(api, operation.name, (request.params.arguments ?? {}) as Record<string, unknown>, actor);
    return toolResult(answer);
  });
  return server;
}

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  if (index !== -1) return argv[index + 1];
  const inline = argv.find((item) => item.startsWith(`--${name}=`));
  return inline?.slice(name.length + 3);
}

export async function main(argv: string[], env: Record<string, string | undefined> = process.env) {
  const api = apiAddress(flag(argv, 'api') ?? env.PROJECTS_API);
  if (!api) {
    process.stderr.write('projects mcp: --api must be this PC\'s local API address, such as http://127.0.0.1:5199.\n');
    process.exitCode = 2;
    return;
  }
  const actor = agentActor(flag(argv, 'actor-label') ?? env.PROJECTS_ACTOR_LABEL ?? 'MCP agent');
  if (!actor) {
    process.stderr.write('projects mcp: --actor-label must be at most 120 characters.\n');
    process.exitCode = 2;
    return;
  }
  const server = createMcpServer(api, actor);
  const transport = new LimitedStdioServerTransport(mcpStdioMessageLimit, process.stdin, process.stdout, checkMcpLine);
  // Standard output carries the protocol only; transport problems, such as an oversize message, go to standard error.
  server.onerror = (error) => process.stderr.write(`projects mcp: ${error.message}
`);
  await server.connect(transport);
}
