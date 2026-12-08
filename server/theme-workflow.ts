import { themeModes, type ThemeMode } from '../src/theme/theme.js';
import { baseRevisionField, requestHash, requestIdField, type OperationContext, type Workflow } from './catalog.ts';
import type { JobStore } from './job-store-types.ts';
import type { ThemeStorePort } from './runtime-ports.ts';

const app = 'Settings → Appearance';
const writeFields = { baseRevision: baseRevisionField('Appearance revision from theme.list.'), requestId: requestIdField };
const idField = { type: 'string', description: 'Theme ID from theme.list.' } as const;

export type ThemeWorkflowPorts = {
  themeStoreFor: (store: JobStore) => ThemeStorePort;
};

/** Build the shared Appearance workflow over a Theme store port (local disk or hosted runtime). */
export function createThemeWorkflow(ports: ThemeWorkflowPorts): Workflow {
  function writeContext(context: OperationContext, operation: string, input: Record<string, unknown>) {
    const { actor, now, store } = context;
    return {
      store: ports.themeStoreFor(store),
      write: { baseRevision: input.baseRevision as number, requestId: input.requestId as string, hash: requestHash(operation, input, actor) },
      meta: { actor, operation, at: now() },
    };
  }

  return {
    name: 'theme',
    refusals: { unknown_theme: 404, starter_read_only: 409, theme_limit: 409, invalid_theme: 400, money_colour_outside_family: 400, theme_save_busy: 423 },
    operations: [
      {
        name: 'theme.list', tool: 'theme_list', title: 'List themes',
        description: 'Read the installed appearance choice, its revision and the available themes.',
        access: 'read', revisioned: false, idempotent: true, destructive: false, subject: 'appearance',
        app, appRoutes: [],
        input: { properties: {}, required: [] },
        run({ store }) {
          return ports.themeStoreFor(store).list();
        },
      },
      {
        name: 'theme.get', tool: 'theme_get', title: 'Read a theme',
        description: 'Read a starter or custom theme, its resolved colours and its warnings in both forms.',
        access: 'read', revisioned: false, idempotent: true, destructive: false, subject: 'appearance',
        app, appRoutes: [],
        input: { properties: { id: idField }, required: ['id'] },
        run({ store }, input) {
          return ports.themeStoreFor(store).get(input.id as string);
        },
      },
      {
        name: 'theme.save', tool: 'theme_save', title: 'Save a custom theme',
        description: 'Save a new custom theme or replace one by ID. The answer includes every colour warning.',
        access: 'write', revisioned: true, idempotent: true, destructive: false, subject: 'appearance',
        app: 'Custom theme editor (planned)', appRoutes: [],
        input: {
          properties: { ...writeFields, theme: { type: 'object', description: 'A diligent.theme schema 1 object. Omit its ID to create a new theme.' } },
          required: ['baseRevision', 'requestId', 'theme'],
        },
        run(context, input) {
          const { store, write, meta } = writeContext(context, 'theme.save', input);
          const { revision, theme, colours, warnings, requestId, replayed } = store.save({ ...write, theme: input.theme as Record<string, unknown> }, meta);
          return { revision, theme, colours, warnings, requestId, replayed };
        },
      },
      {
        name: 'theme.remove', tool: 'theme_remove', title: 'Remove a custom theme',
        description: 'Remove a custom theme. If selected, GitHub takes its place and the mode is kept.',
        access: 'write', revisioned: true, idempotent: true, destructive: true, subject: 'appearance',
        app: 'Custom theme editor (planned)', appRoutes: [],
        input: { properties: { ...writeFields, id: idField }, required: ['baseRevision', 'requestId', 'id'] },
        run(context, input) {
          const { store, write, meta } = writeContext(context, 'theme.remove', input);
          return store.remove({ ...write, id: input.id as string }, meta);
        },
      },
      {
        name: 'theme.choose', tool: 'theme_choose', title: 'Choose appearance',
        description: 'Choose an installed theme and set its mode to System, Light or Dark.',
        access: 'write', revisioned: true, idempotent: true, destructive: false, subject: 'appearance',
        app, appRoutes: [],
        input: {
          properties: {
            ...writeFields,
            mode: { type: 'string', enum: [...themeModes], description: 'System, light or dark, in lower case.' },
            theme: { type: 'string', description: 'Optional theme ID from theme.list. Omit to keep the current theme.' },
          },
          required: ['baseRevision', 'requestId', 'mode'],
        },
        run(context, input) {
          const { store, write, meta } = writeContext(context, 'theme.choose', input);
          return store.choose({ ...write, mode: input.mode as ThemeMode, theme: input.theme as string | undefined }, meta);
        },
      },
    ],
  };
}
