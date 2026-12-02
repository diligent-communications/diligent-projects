import { themeModes, type ThemeMode } from '../src/theme/theme.js';
import { baseRevisionField, OperationFailure, requestHash, requestIdField, type Workflow } from './catalog.ts';
import { createThemeStore } from './theme-store.ts';

const themes = [{ id: 'github', name: 'GitHub' }];
const app = 'Settings → Appearance → Light or dark';

export const themeWorkflow: Workflow = {
  name: 'theme',
  refusals: { unknown_theme: 404 },
  operations: [
    {
      name: 'theme.list', tool: 'theme_list', title: 'List themes',
      description: 'Read the installed appearance choice, its revision and the available themes.',
      access: 'read', revisioned: false, idempotent: true, destructive: false, subject: 'appearance',
      app, appRoutes: [],
      input: { properties: {}, required: [] },
      run({ store }) {
        return { ...createThemeStore(store.directory).read(), themes };
      },
    },
    {
      name: 'theme.choose', tool: 'theme_choose', title: 'Choose appearance',
      description: 'Set the installed appearance to follow the device, always use light or always use dark.',
      access: 'write', revisioned: true, idempotent: true, destructive: false, subject: 'appearance',
      app, appRoutes: [],
      input: {
        properties: {
          baseRevision: baseRevisionField('Appearance revision from theme.list.'),
          requestId: requestIdField,
          mode: { type: 'string', enum: [...themeModes], description: 'System, light or dark, in lower case.' },
          theme: { type: 'string', description: 'Optional theme ID from theme.list. Omit to keep the current theme.' },
        },
        required: ['baseRevision', 'requestId', 'mode'],
      },
      run({ store, actor, now }, input) {
        const theme = input.theme as string | undefined;
        if (theme !== undefined && !themes.some(({ id }) => id === theme)) {
          throw new OperationFailure('unknown_theme', 'That theme is unavailable. Read theme.list for the available themes.');
        }
        return createThemeStore(store.directory).choose({
          baseRevision: input.baseRevision as number,
          requestId: input.requestId as string,
          hash: requestHash('theme.choose', input, actor),
          mode: input.mode as ThemeMode,
          theme,
        }, { actor, operation: 'theme.choose', at: now() });
      },
    },
  ],
};
