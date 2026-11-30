/**
 * End to end on a synthetic job: an agent builds a schedule from the template, moves a date and confirms it through
 * the `projects` CLI and the MCP server, and reads back the same saved revision the app's own Schedule transport
 * reads. The app's sync (`schedule.save`) and the agent's single edits hit the same rules on the same local API.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createJobStore } from '../server/job-store.ts';
import { handleApi } from '../server/local-api.ts';
import { scheduleOperations, type OperationAnswer } from '../server/operations.ts';
import { applyScheduleEdit } from '../src/schedule/engine.ts';
import type { ScheduleDocument, ScheduleTask } from '../src/schedule/model.ts';
import { httpScheduleTransport } from '../src/schedule/http-transport.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

async function startApi() {
  const directory = mkdtempSync(join(tmpdir(), 'projects-schedule-agent-'));
  const store = createJobStore(directory);
  const server: Server = createServer((request, response) => {
    handleApi(store, request, response).catch((error: unknown) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'local_api_failed' }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const api = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  return {
    api,
    /** The app's Schedule transport, as the browser uses it behind the dev server's /api proxy. */
    app: httpScheduleTransport((url, init) => fetch(`${api}${String(url)}`, init)),
    async close() {
      server.close();
      await once(server, 'close');
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function runProjects(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', 'agent/projects.ts', ...args], {
      cwd: root,
      env: { ...process.env, ...env },
      timeout: 30_000,
    }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? -1 : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

type Call = (operation: string, input: Record<string, unknown>) => Promise<OperationAnswer>;

function ok(answer: OperationAnswer): Record<string, unknown> {
  if (!answer.ok) assert.fail(`${answer.operation} refused: ${answer.error.code} ${answer.error.message}`);
  return answer.result as Record<string, unknown>;
}

function refusedWith(answer: OperationAnswer, code: string) {
  assert.equal(answer.ok, false, `${answer.operation} should be refused with ${code}`);
  if (!answer.ok) assert.equal(answer.error.code, code);
}

function task(result: Record<string, unknown>, taskId: string): ScheduleTask {
  const found = (result.schedule as ScheduleDocument).tasks.find((item) => item.taskId === taskId);
  if (!found) assert.fail(`missing task ${taskId}`);
  return found;
}

/** The scenario both routes run: template, assign, confirm, move a confirmed date, confirm again, read back. */
async function agentBuildsSchedule(call: Call, jobId: string, label: string) {
  ok(await call('job.create', { jobId, customerName: 'Synthetic Customer', siteLabel: '100 Synthetic Street' }));
  refusedWith(await call('schedule.read', { jobId }), 'unknown_schedule');
  const templates = ok(await call('schedule.templates', {})) as unknown as Array<{ id: string }>;
  assert.equal(templates[0]?.id, 'house-build-starter');

  const started = ok(await call('schedule.start', { jobId, requestId: `${jobId}-start`, templateId: 'house-build-starter', anchorDate: '2027-03-01' }));
  assert.equal(started.revision, 1);
  assert.deepEqual((started.history as { actor: unknown }).actor, { kind: 'agent', label });
  // Repeating the same start returns the first result.
  assert.equal(ok(await call('schedule.start', { jobId, requestId: `${jobId}-start`, templateId: 'house-build-starter', anchorDate: '2027-03-01' })).replayed, true);

  ok(await call('schedule.task.assign', { jobId, baseRevision: 1, requestId: `${jobId}-assign`, taskId: 'excavation', assignedContact: 'Sample Excavating Co' }));
  const confirmed = ok(await call('schedule.task.confirmation', { jobId, baseRevision: 2, requestId: `${jobId}-confirm`, taskId: 'excavation', status: 'confirmed' }));
  assert.equal(task(confirmed, 'excavation').confirmed, true);
  const calendar = ok(await call('schedule.calendar', { jobId, month: '2027-03', date: task(confirmed, 'excavation').start }));
  assert.equal(calendar.revision, 3);

  // Moving the confirmed task keeps its contractor and makes it tentative until it is confirmed again.
  const moved = ok(await call('schedule.task.start', { jobId, baseRevision: 3, requestId: `${jobId}-move`, taskId: 'excavation', start: '2027-03-10' }));
  assert.deepEqual([task(moved, 'excavation').start, task(moved, 'excavation').assignedContact, task(moved, 'excavation').confirmed], ['2027-03-10', 'Sample Excavating Co', false]);
  assert.ok((moved.moves as Array<{ taskId: string; madeTentative: boolean }>).some((move) => move.taskId === 'excavation' && move.madeTentative));
  // A write on the older revision is refused and changes nothing.
  refusedWith(await call('schedule.task.duration', { jobId, baseRevision: 3, requestId: `${jobId}-late`, taskId: 'excavation', durationDays: 4 }), 'stale_base_revision');

  const reconfirmed = ok(await call('schedule.task.confirmation', { jobId, baseRevision: 4, requestId: `${jobId}-reconfirm`, taskId: 'excavation', status: 'confirmed' }));
  assert.equal(reconfirmed.revision, 5);
  assert.equal(task(reconfirmed, 'excavation').confirmedForStart, '2027-03-10');
  const read = ok(await call('schedule.read', { jobId }));
  assert.equal(read.revision, 5);
  for (const entry of read.history as Array<{ actor: unknown }>) assert.deepEqual(entry.actor, { kind: 'agent', label });
  return read;
}

/** What the app reads for the job's schedule: its own transport, as ScheduleRoute opens the screen. */
async function appCopy(api: Awaited<ReturnType<typeof startApi>>, jobId: string) {
  const saved = await api.app.read(jobId);
  if (!saved) assert.fail('the app found no schedule');
  return saved;
}

test('an agent builds, moves and confirms a synthetic schedule through the CLI, and the app reads the same saved revision', async () => {
  const api = await startApi();
  try {
    const env = { PROJECTS_API: api.api, PROJECTS_ACTOR_LABEL: 'Synthetic CLI agent' };
    const call: Call = async (operation, input) => {
      const result = await runProjects([operation, '--input', JSON.stringify(input)], env);
      const answer = JSON.parse(result.stdout) as OperationAnswer;
      assert.equal(result.code, answer.ok ? 0 : 1);
      return answer;
    };
    const read = await agentBuildsSchedule(call, 'SYN-JOB-SCH-CLI', 'Synthetic CLI agent');
    const app = await appCopy(api, 'SYN-JOB-SCH-CLI');
    assert.equal(app.revision, read.revision);
    assert.deepEqual(app.document, read.schedule);

    // Flags, a made-up requestId, and the word null clearing the job start.
    const cleared = await runProjects(['schedule.anchor.set', '--jobId', 'SYN-JOB-SCH-CLI', '--baseRevision', '5', '--anchorDate', 'null'], env);
    assert.equal(cleared.code, 0, cleared.stdout);
    const clearedAnswer = ok(JSON.parse(cleared.stdout) as OperationAnswer);
    assert.equal((clearedAnswer.schedule as ScheduleDocument).anchorDate, null);
    assert.match(String(clearedAnswer.requestId), /^req-/);
    const help = await runProjects(['help'], env);
    for (const operation of scheduleOperations) assert.ok(help.stdout.includes(operation.name), operation.name);
  } finally {
    await api.close();
  }
});

test('an agent builds, moves and confirms a synthetic schedule through the MCP server, and the app reads the same saved revision', async () => {
  const api = await startApi();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--experimental-strip-types', '--no-warnings', 'agent/mcp-server.ts', '--api', api.api, '--actor-label', 'Synthetic MCP agent'],
    cwd: root,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'synthetic-test-client', version: '0.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    for (const operation of scheduleOperations) {
      const tool = tools.find((item) => item.name === operation.tool);
      assert.ok(tool, operation.tool);
      assert.equal(tool.annotations?.readOnlyHint, operation.access === 'read');
      assert.equal(tool.annotations?.destructiveHint, operation.destructive);
      assert.equal(tool.annotations?.idempotentHint, operation.idempotent);
    }
    assert.equal(tools.find((item) => item.name === 'schedule_task_remove')?.annotations?.destructiveHint, true);
    const call: Call = async (operation, input) => {
      const tool = scheduleOperations.find((item) => item.name === operation)?.tool ?? operation.replaceAll('.', '_');
      const result = await client.callTool({ name: tool, arguments: input });
      const answer = result.structuredContent as OperationAnswer;
      assert.equal(result.isError === true, !answer.ok);
      return answer;
    };
    const read = await agentBuildsSchedule(call, 'SYN-JOB-SCH-MCP', 'Synthetic MCP agent');
    const app = await appCopy(api, 'SYN-JOB-SCH-MCP');
    assert.equal(app.revision, read.revision);
    assert.deepEqual(app.document, read.schedule);

    // A person's edit through the app's sync lands as the next revision, recorded as a person, and the agent sees it.
    const edited = applyScheduleEdit(app.document, { kind: 'setDuration', taskId: 'framing', durationDays: 12 });
    const saved = await api.app.save({ jobId: 'SYN-JOB-SCH-MCP', requestId: 'app-sync-1', baseRevision: app.revision, schedule: edited });
    assert.equal(saved.kind, 'accepted');
    const after = ok(await call('schedule.read', { jobId: 'SYN-JOB-SCH-MCP' }));
    assert.equal(after.revision, 6);
    assert.equal(task(after, 'framing').durationDays, 12);
    const last = (after.history as Array<{ actor: unknown; operation: string }>).at(-1);
    assert.deepEqual([last?.actor, last?.operation], [{ kind: 'person' }, 'schedule.save']);

    // The app's copy on the older revision meets the agent's write as a conflict with the saved copy, not an overwrite.
    ok(await call('schedule.task.rename', { jobId: 'SYN-JOB-SCH-MCP', baseRevision: 6, requestId: 'agent-rename', taskId: 'framing', name: 'Framing and sheathing' }));
    const stale = await api.app.save({ jobId: 'SYN-JOB-SCH-MCP', requestId: 'app-sync-2', baseRevision: 6, schedule: edited });
    assert.equal(stale.kind, 'conflict');
    if (stale.kind === 'conflict') {
      assert.equal(stale.serverRevision, 7);
      assert.equal(stale.serverDocument.tasks.find((item) => item.taskId === 'framing')?.name, 'Framing and sheathing');
    }
  } finally {
    await client.close();
    await api.close();
  }
});

test('the app sync and agent edits hit the same Schedule rules', async () => {
  const api = await startApi();
  try {
    // A schedule belongs to a job that exists: neither the agent's start nor the app's first sync can make one without it.
    const env = { PROJECTS_API: api.api };
    const startNoJob = JSON.parse((await runProjects(['schedule.start', '--jobId', 'SYN-JOB-NONE', '--requestId', 'start-none'], env)).stdout) as OperationAnswer;
    refusedWith(startNoJob, 'unknown_job');

    const call: Call = async (operation, input) => JSON.parse((await runProjects([operation, '--input', JSON.stringify(input)], env)).stdout) as OperationAnswer;
    ok(await call('job.create', { jobId: 'SYN-JOB-SCH-RULES' }));
    const started = ok(await call('schedule.start', { jobId: 'SYN-JOB-SCH-RULES', requestId: 'start', anchorDate: '2027-03-01' }));
    const document = started.schedule as ScheduleDocument;

    // No operation edits phases, so the app's whole-document sync cannot either.
    const renamedPhase = { ...document, phases: document.phases.map((phase, index) => (index === 0 ? { ...phase, name: 'Renamed phase' } : phase)) };
    const refused = await api.app.save({ jobId: 'SYN-JOB-SCH-RULES', requestId: 'app-phase', baseRevision: 1, schedule: renamedPhase });
    assert.equal(refused.kind, 'refused');
    if (refused.kind === 'refused') assert.equal(refused.code, 'invalid_input');
    // A loop is refused the same way on both routes.
    const looped = applyScheduleEdit(document, { kind: 'setDuration', taskId: 'site-layout', durationDays: 1 });
    looped.tasks.find((item) => item.taskId === 'site-layout')!.predecessorId = 'excavation';
    const appLoop = await api.app.save({ jobId: 'SYN-JOB-SCH-RULES', requestId: 'app-loop', baseRevision: 1, schedule: looped });
    assert.equal(appLoop.kind === 'refused' ? appLoop.code : appLoop.kind, 'dependency_cycle');
    refusedWith(await call('schedule.task.link', { jobId: 'SYN-JOB-SCH-RULES', baseRevision: 1, requestId: 'agent-loop', taskId: 'site-layout', predecessorTaskId: 'excavation', lagDays: 0, scheduleMode: 'dependency' }), 'dependency_cycle');
    assert.equal((await appCopy(api, 'SYN-JOB-SCH-RULES')).revision, 1);
  } finally {
    await api.close();
  }
});

test('every Schedule edit a person can make in the app has a catalog operation', () => {
  // Each kind of ScheduleEdit the sheet applies (src/schedule/engine.ts), and the screen's start and sync.
  const appActions: Record<string, string> = {
    startSchedule: 'schedule.start',
    setAnchor: 'schedule.anchor.set',
    moveStart: 'schedule.task.start',
    setDuration: 'schedule.task.duration',
    setFinish: 'schedule.task.finish',
    link: 'schedule.task.link',
    setScheduleMode: 'schedule.task.mode',
    setConfirmed: 'schedule.task.confirmation',
    assign: 'schedule.task.assign',
    setComplete: 'schedule.task.completion',
    rename: 'schedule.task.rename',
    addTask: 'schedule.task.add',
    removeTask: 'schedule.task.remove',
    deviceSync: 'schedule.save',
    readSheet: 'schedule.read',
    readCalendar: 'schedule.calendar',
  };
  const names = new Set(scheduleOperations.map((operation) => operation.name));
  for (const [action, operation] of Object.entries(appActions)) assert.ok(names.has(operation), `${action} -> ${operation}`);
});
