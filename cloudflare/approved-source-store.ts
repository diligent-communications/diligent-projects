import type { Actor } from '../src/jobs/revision.ts';
import type { TemplateFieldClass } from '../src/documents/original-contract-template.ts';
import type { TransactionalStorageLike } from './types.ts';

export type SourceObject = {
  sha256: string;
  byteLength: number;
  mediaType: string;
};

export type TemplateSource = {
  kind: 'template';
  sourceId: string;
  docx: SourceObject;
  pin: SourceObject;
  schema: string;
  bodyParagraphs: number;
  tables: number;
  places: number;
  classCounts: Record<TemplateFieldClass, number>;
  approval: { scope: 'synthetic_fixture'; reference: string } | PrivateApprovalRecord;
};

/**
 * Provenance of a source admitted under the protected private approval. It names the stable approval ID and the
 * approved document edition; the custody version is assigned separately on commit. The opaque owner approval
 * reference stays in protected configuration only.
 */
export type PrivateApprovalRecord = { scope: 'private_approval'; approvalId: string; edition: string };

export type FormSource = {
  kind: 'form';
  sourceId: string;
  pdf: SourceObject;
  formRevision: string;
  approval: { scope: 'agency_registry' | 'synthetic_fixture'; reference: string; registryDigest: string }
    | PrivateApprovalRecord & { descriptor: string };
};

export type ApprovedSource = TemplateSource | FormSource;
export type ApprovedSourceVersion = ApprovedSource & { version: number; owner: string; actor: Actor; at: string };
type Receipt = { hash: string; result: Record<string, unknown> };

export function initApprovedSourceSchema({ sql }: TransactionalStorageLike) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS approved_source_versions (
      version INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      record_json TEXT NOT NULL,
      UNIQUE (kind, source_id, version)
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS approved_source_current (
      kind TEXT NOT NULL,
      source_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      PRIMARY KEY (kind, source_id),
      FOREIGN KEY (kind, source_id, version) REFERENCES approved_source_versions(kind, source_id, version)
    )
  `);
  sql.exec(`
    CREATE TABLE IF NOT EXISTS approved_source_requests (
      request_id TEXT PRIMARY KEY,
      request_hash TEXT NOT NULL,
      result_json TEXT NOT NULL
    )
  `);
}

/** Commit methods are used together inside the enclosing workspace SQLite transaction. */
export function approvedSourceStore({ sql }: TransactionalStorageLike) {
  return {
    revision() {
      return sql.exec<{ revision: number }>('SELECT COALESCE(MAX(version), 0) AS revision FROM approved_source_versions').one().revision;
    },
    current(kind: ApprovedSource['kind'], sourceId?: string) {
      const bindings = sourceId === undefined ? [kind] : [kind, sourceId];
      return sql.exec<{ record_json: string }>(`
        SELECT versions.record_json FROM approved_source_current AS current
        JOIN approved_source_versions AS versions
          ON versions.version = current.version AND versions.kind = current.kind AND versions.source_id = current.source_id
        WHERE current.kind = ? ${sourceId === undefined ? '' : 'AND current.source_id = ?'}
        ORDER BY versions.version DESC
      `, ...bindings).toArray().map((row) => JSON.parse(row.record_json) as ApprovedSourceVersion);
    },
    receipt(requestId: string): Receipt | undefined {
      const row = sql.exec<{ request_hash: string; result_json: string }>(
        'SELECT request_hash, result_json FROM approved_source_requests WHERE request_id = ?', requestId,
      ).toArray()[0];
      return row && { hash: row.request_hash, result: JSON.parse(row.result_json) as Receipt['result'] };
    },
    append(record: ApprovedSourceVersion) {
      const { kind, sourceId, version } = record;
      sql.exec('INSERT INTO approved_source_versions VALUES (?, ?, ?, ?)', version, kind, sourceId, JSON.stringify(record));
      sql.exec(`
        INSERT INTO approved_source_current VALUES (?, ?, ?)
        ON CONFLICT(kind, source_id) DO UPDATE SET version = excluded.version
      `, kind, sourceId, version);
    },
    saveReceipt(requestId: string, receipt: Receipt) {
      sql.exec('INSERT INTO approved_source_requests VALUES (?, ?, ?)', requestId, receipt.hash, JSON.stringify(receipt.result));
    },
  };
}
