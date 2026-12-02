# Back up Projects

In the app, open **Settings → Backup** and choose **Download backup**. The footer reports progress and then the
result. Keep the ZIP in a location you choose outside the active data folder.

On the same computer, with the Projects local API running, use the CLI with an output path you choose:

```sh
npm run --silent projects -- backup.export --out <path-to-backup.zip>
```

The CLI checks every entry's length and SHA-256 against the manifest, then prints a receipt with the absolute path,
the ZIP's byte length and SHA-256, and the counts. It refuses a destination that exists. Supply
`--overwrite true` only when you intend to replace that file.

Without `--out`, `projects backup.export` returns the manifest. In MCP, call `backup_export`, then call
`backup_read_entry` with each entry's `path` and `sha256`. An entry over 8,388,608 bytes takes multiple calls.
Pass the number of bytes already received as `offset`. Decode each returned base64 range and concatenate the bytes
in offset order. Check the result's length and SHA-256 against the manifest. If a call returns `backup_changed`,
start again with a fresh manifest. If a previously listed file is now absent, also start again.

## Contents

The ZIP contains `backup.json` and the exact bytes of the local stores. It includes jobs and revision history,
schedules, Draw books, invoices, customers, settings, loaded document wording, and stored files such as job documents,
vendor bills, signed copies and logos. The manifest lists paths, byte lengths, SHA-256 digests, and counts. Its file
count covers files alongside the store records, including document metadata. The manifest's total bytes are the sum of
the stored entries' lengths.

The manifest lists any excluded `device-edits.json`, `*.tmp`, `.staging-*` and `.meta-*` paths it finds. The live
device edit view and edits still waiting on another device are outside the backup. The local API serves the backup
over loopback. The ZIP is stored without compression and contains business data in its original form.

## Put a backup back by hand

1. Stop Projects, including its local API. Find the data folder used by that install.
2. Move the current data folder aside and keep it intact. Create an empty data folder at the original location.
3. Unpack the ZIP into the empty folder, preserving all relative paths. Keep the generated `backup.json` with the
   backup ZIP. If your unzip tool extracted it, move it out of the data folder before starting Projects.
4. Start Projects and check the restored jobs and documents.
