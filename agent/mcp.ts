/**
 * The Projects MCP server: every Estimate catalog operation as an MCP tool, over stdio.
 *
 *   npm run mcp -- [--api http://127.0.0.1:5199] [--actor-label "Estimating agent"]
 *
 * Tools are made from the operation catalog with nothing added. Each call goes to the local API's
 * `POST /api/operations/<name>`, recorded as an agent. Standard output carries the protocol only.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { jsonSchema, operations, type OperationAnswer } from '../server/operations.ts';
import type { Actor } from '../src/jobs/revision.ts';
import { actorFrom, apiAddress, callOperation } from './client.ts';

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
      destructiveHint: operation.name === 'document.remove' || operation.name === 'job.save_snapshot',
      idempotentHint: operation.access === 'read' || operation.revisioned || operation.name === 'job.create',
      openWorldHint: false,
    },
  }));
}

export function toolResult(answer: OperationAnswer) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(answer) }],
    structuredContent: answer as unknown as Record<string, unknown>,
    isError: !answer.ok,
  };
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
  const actor = actorFrom('agent', flag(argv, 'actor-label') ?? env.PROJECTS_ACTOR_LABEL ?? 'MCP agent');
  if (!actor) {
    process.stderr.write('projects mcp: --actor-label must be at most 120 characters.\n');
    process.exitCode = 2;
    return;
  }
  const server = createMcpServer(api, actor);
  await server.connect(new StdioServerTransport());
}
