import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';

// The grid component is a pinned copy: each file must be the one its record names, by size and SHA-256. The expected
// values are the record's, written when the copy was taken, not anything the program computes.
const folder = new URL('../../public/grid/', import.meta.url);
const RECORD = 'PINNED.md';

type Pinned = { file: string; bytes: number; sha256: string };

function pinnedFiles(record: string): Pinned[] {
  return Array.from(record.matchAll(/^\| `([^`]+)` \| [^|]+ \| (\d+) \| `([0-9a-f]{64})` \|$/gm), ([, file, bytes, sha256]) => ({
    file: file!,
    bytes: Number(bytes),
    sha256: sha256!,
  }));
}

test('each copied grid file is the pinned file, by size and SHA-256', async () => {
  const record = (await readFile(new URL(RECORD, folder), 'utf8')).replaceAll('\r\n', '\n');
  const pinned = pinnedFiles(record);
  assert.deepEqual(
    pinned.map((one) => one.file).sort(),
    ['LICENSE-tabulator', 'dilli-grid.browser.js', 'dilli-grid.css', 'tabulator.min.css', 'tabulator.min.js'],
    'the record lists the five copied files',
  );
  // The same values Diligent Communications records for this copy, version 2.5.18 over Tabulator 6.7.1.
  assert.equal(pinned.find((one) => one.file === 'dilli-grid.browser.js')?.sha256, '33116715190f4f2cc49b64d08d275c8543a4d34c4d8a7ec22a94e4696a7ef0d6');
  assert.equal(pinned.find((one) => one.file === 'tabulator.min.js')?.sha256, 'ab294457cabbded4acf633a66912ca6358a71e6590e0c245369ca05d7e4ccfd1');
  for (const one of pinned) {
    const bytes = await readFile(new URL(one.file, folder));
    assert.equal(bytes.length, one.bytes, `${one.file} has the recorded size`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), one.sha256, `${one.file} has the recorded SHA-256`);
  }
});

test('the grid folder holds only the copied files and their record', async () => {
  const record = (await readFile(new URL(RECORD, folder), 'utf8')).replaceAll('\r\n', '\n');
  const listed = [...pinnedFiles(record).map((one) => one.file), RECORD].sort();
  const entries = await readdir(folder, { withFileTypes: true });
  assert.deepEqual(entries.map((entry) => entry.name).sort(), listed);
  assert.ok(entries.every((entry) => entry.isFile()), 'every entry is a plain file');
});

test("Tabulator's licence notice is beside the copy", async () => {
  const notice = await readFile(new URL('LICENSE-tabulator', folder), 'utf8');
  assert.match(notice, /MIT License/);
  assert.match(notice, /Permission is hereby granted, free of charge/);
});
