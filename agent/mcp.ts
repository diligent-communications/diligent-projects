/**
 * The Projects MCP server: every Estimate catalog operation as an MCP tool, over stdio.
 *
 *   npm run --silent mcp -- [--api http://127.0.0.1:5199] [--actor-label "Estimating agent"]
 *
 * Tools are made from the operation catalog with nothing added. Each call goes to the local API's
 * `POST /api/operations/<name>`, recorded as an agent. Standard output carries the protocol only.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { jsonSchema, operations, type OperationAnswer } from '../server/operations.ts';
import type { Actor } from '../src/jobs/revision.ts';
import { agentActor, apiAddress, callOperation } from './client.ts';
import { LimitedStdioServerTransport } from './mcp-stdio.ts';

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
  const transport = new LimitedStdioServerTransport(mcpStdioMessageLimit);
  // Standard output carries the protocol only; transport problems, such as an oversize message, go to standard error.
  server.onerror = (error) => process.stderr.write(`projects mcp: ${error.message}
`);
  await server.connect(transport);
}
