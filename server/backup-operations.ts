import { backupManifest, backupRangeLimit, readBackupEntry } from './backup.ts';
import { OperationFailure, type OperationDefinition, type Workflow } from './catalog.ts';

const common = { access: 'read', destructive: false, idempotent: true, revisioned: false, subject: 'backup' } as const;

const operations: OperationDefinition[] = [
  {
    ...common,
    name: 'backup.export',
    tool: 'backup_export',
    title: 'Export backup manifest',
    description: 'List every backed-up path, byte length and SHA-256, with exclusions, counts and total bytes. Use backup.read_entry to fetch bytes or CLI --out to save the ZIP.',
    app: 'Settings / Backup: Download backup',
    appRoutes: ['GET /api/backup'],
    input: { properties: {}, required: [] },
    run: ({ store, now }) => {
      const manifest = backupManifest(store.directory, now());
      // A large tool answer is sent once as JSON text inside the MCP JSON-RPC result.
      // Leave space within the 16 MiB stdio limit for the result envelope and request ID.
      if (Buffer.byteLength(JSON.stringify(JSON.stringify(manifest))) > 16 * 1024 * 1024 - 1024) {
        throw new OperationFailure('backup_too_large', 'The manifest is too large for one message. Download the ZIP.');
      }
      return manifest;
    },
  },
  {
    ...common,
    name: 'backup.read_entry',
    tool: 'backup_read_entry',
    title: 'Read a backup entry',
    description: 'Read bytes as base64, using the path and SHA-256 from backup.export. If the bytes changed, export the manifest again.',
    app: 'Settings / Backup: entries inside the download',
    appRoutes: [],
    input: {
      properties: {
        path: { type: 'string', minLength: 1, description: 'Relative entry path from the manifest, using /.' },
        sha256: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'SHA-256 of the whole entry from the manifest.' },
        offset: { type: 'integer', minimum: 0, description: 'Starting byte offset. Defaults to 0.' },
        length: { type: 'integer', minimum: 1, maximum: backupRangeLimit, description: 'Maximum bytes to return. Defaults to 8,388,608.' },
      },
      required: ['path', 'sha256'],
    },
    run: ({ store }, { path, sha256, offset = 0, length = backupRangeLimit }) =>
      readBackupEntry(store.directory, path as string, sha256 as string, offset as number, length as number),
  },
];

export const backupWorkflow: Workflow = {
  name: 'backup',
  operations,
  refusals: { backup_entry_unknown: 404, backup_changed: 409, backup_unreadable: 503, backup_incomplete_invoice_paper: 503, backup_incomplete_draw_original: 503, backup_too_large: 413 },
};
