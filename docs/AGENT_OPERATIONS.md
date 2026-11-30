# Agent operations

Anything a person can do in Projects, an agent can do too. Each shipped operation has one entry in the operation catalog, `server/operations.ts`. The local API's `POST /api/operations/<name>`, the `projects` CLI and the MCP server all run that entry through `runOperation`, so they share one set of rules. The app's own routes do not run catalog entries; they hold the app's sync write to the same rules, as described under [The app's sync write](#the-apps-sync-write):

- **Validation.** Inputs are checked against the catalog's input schema with no coercion. `"12"`, `1.5`, `true` and unknown fields are refused, `0` stays `0`, and `null` means "not known yet". Customer name, phone and site address are at most 500 characters. Estimate edits then run the same model functions the app runs (`src/estimate/model.ts`), so a quantity, manual cost or Reconnect whose amount is outside the range the estimate can store is refused with `amount_out_of_range` and changes nothing.
- **Optimistic concurrency.** Every write to an existing job needs `baseRevision`. If it is missing, the answer is `base_revision_required` (HTTP 428). If the job has moved on, the answer is `stale_base_revision` (HTTP 409) with `serverRevision`. Nothing is written in either case.
- **Idempotent retries.** Every write to an existing job takes a `requestId`. Sending the same request again with the same `requestId` returns the original saved result with `replayed: true`, and adds no revision, line or document. Retries are keyed by the request ID plus a hash of the operation, every input (including `baseRevision`) and the actor. Reusing a `requestId` with any difference, such as a newer `baseRevision`, is refused with `request_id_reused` (HTTP 409).
- **Actor history.** Every revision records who saved it: `{ "kind": "person" }` for the app, or `{ "kind": "agent", "label": "..." }` for the CLI and MCP server. The CLI and MCP server always record an agent; only the label can be set. It also records the operation and the time. Revision 1 records who created the job. `job.read` returns the history, and `revision.read` returns the exact saved snapshot of any revision.
- **Record IDs.** The IDs are the app's own: the job ID, template line IDs such as `materials`, and document IDs. An ID starts with a letter or digit and uses only letters, digits, `.`, `_` and `-`, up to 81 characters. A document ID is at most 76 characters, because its stored record `<id>.json` must be a valid ID too. An agent's document ID defaults to `doc-<requestId>`, or to `doc-<SHA-256 of requestId>` when that would be longer than 76 characters, so a retry with the same `requestId` gets the same ID.
- **Documents.** An attached file is 1 byte to 8 MB (8,388,608 bytes), sent as base64. Its bytes are written to a temporary file and read back and checked by length and SHA-256, outside the store's read-and-write step. Only once every check of the new revision has passed, including the job size limit, are they moved into place under the document ID with one rename and the revision saved. A refused attach (`job_too_large`, `stale_base_revision`, `details_required` and the rest) stores nothing, leaves no partial file, and leaves the document ID free for a later attach. A document ID names one file for good: once stored, the ID is never given different bytes, even after the document is removed from the job, so earlier revisions keep their source file. Reusing it with different bytes is refused with `document_id_exists` (HTTP 409). `document.read` checks the stored bytes against the stored record and the job's saved record of the document; a mismatch is refused with `document_integrity_mismatch` and no bytes are returned.
- **Preview.** `preview.read` calls `buildPacket`, the same function the app's Preview screen uses, on the saved snapshot of the requested revision. For that revision its packet equals the one the app pins. It returns the packet data and amount labels, not the rendered page. Nothing is signed or sent. A job has no accepted or signed state in this slice.

## Running it

```sh
npm run api                                             # the local API on http://127.0.0.1:5199 (the only writer of data/)
npm run --silent projects -- help                       # list operations
npm run --silent projects -- help estimate.set_quantity # one operation's inputs
npm run --silent projects -- catalog                    # the whole catalog as JSON
npm run --silent projects -- job.read --jobId SYN-JOB-1
npm run --silent projects -- estimate.set_quantity --jobId SYN-JOB-1 --baseRevision 4 --lineId exterior-doors --quantity 2
npm run --silent projects -- document.attach --jobId SYN-JOB-1 --baseRevision 2 --file checks/fixtures/synthetic-plan.txt --mediaType text/plain
npm run mcp -- --actor-label "Estimating agent"          # MCP server on stdio
```

`--silent` keeps npm's own script banner off standard output, so the output is the JSON answer and nothing else. Calling Node directly does the same: `node --experimental-strip-types agent/projects.ts job.read --jobId SYN-JOB-1`.

The CLI prints the operation's JSON answer, `{ "ok": true, "operation", "result" }` or `{ "ok": false, "operation", "error": { "code", "message", "details"? } }`, on standard output. It exits 0 on success, 1 on a refusal and 2 when the command itself could not be read. A command that could not be read never reaches the API. A write left without `--requestId` gets a new one, which is shown in the answer. When the API does not answer (`api_unreachable`), the write may still have been saved, so the answer carries that `requestId` in `error.details.requestId`: read the job, then send the write again with that `--requestId`. A request body over the API's 12 MB limit is answered with `payload_too_large` (HTTP 413). `--actor-label` (or `PROJECTS_ACTOR_LABEL`) names the agent in history. `--api` (or `PROJECTS_API`) must be a `http://127.0.0.1:<port>` address.

To register the MCP server with an MCP client, give it the command `node --experimental-strip-types agent/mcp-server.ts --actor-label "<agent name>"` and the working directory of this repository. Each tool returns the JSON answer as text in `content[0].text`, and sets `isError` on a refusal. An answer of up to 1 MiB of JSON is also sent as `structuredContent`; a larger one, such as `document.read` of a large file, is sent only as text so its base64 is not doubled. Read tools carry `readOnlyHint`.

MCP stdio carries each message as one line of JSON, and an 8 MB file is 11,184,812 base64 characters, so messages carrying one are about 11.2 MB:

- **The server** reads messages of up to 16 MiB (16,777,216 bytes, `mcpStdioMessageLimit` in `agent/mcp.ts`), so `document.attach` of an 8 MB file fits. A file over 8 MB that fits in that message is refused by the operation with `document_too_large`. A message over 16 MiB is not read: its request is answered with JSON-RPC error `-32600`, nothing runs, and the session stays open. (The SDK's own `StdioServerTransport` closes the session instead, so the server uses `agent/mcp-stdio.ts`.)
- **The client** must accept messages of about 11.2 million bytes to receive `document.read` of an 8 MB file. The MCP SDK's `StdioClientTransport` (1.32.2) defaults to 10 MiB, which holds the answer for a file up to about 7.8 million bytes; pass `maxBufferSize: 16 * 1024 * 1024`. With the default, a larger answer ends that client's session. Other MCP clients have their own limits.

Both the CLI and the MCP server go through the local API rather than opening `data/` themselves, so the API stays the single writer of the job store. Use Node 24.

## Parity checklist: Estimate

| Operation | Access | In the app | HTTP API | CLI | MCP tool |
| --- | --- | --- | --- | --- | --- |
| `template.read` | read | Job screen: Start estimate uses this template | `POST /api/operations/template.read` | `projects template.read` | `template_read` |
| `job.create` | write | Home screen: New job | `POST /api/jobs` (app), `POST /api/operations/job.create` | `projects job.create` | `job_create` |
| `job.read` | read | Opening the job | `GET /api/jobs/:jobId` (app), `POST /api/operations/job.read` | `projects job.read` | `job_read` |
| `revision.read` | read | Draft status "Saved revision N" | `POST /api/operations/revision.read` | `projects revision.read` | `revision_read` |
| `job.update_details` | write | Job screen: Customer name, phone, site address | sync `POST /api/jobs/:jobId/draft`, `POST /api/operations/job.update_details` | `projects job.update_details` | `job_update_details` |
| `document.attach` | write | Job screen: Plan or supporting document picker | sync `POST /api/jobs/:jobId/documents` + `/draft`, `POST /api/operations/document.attach` | `projects document.attach --file <path>` | `document_attach` |
| `document.read` | read | Job screen: Reopen {name} on a document | `GET /api/jobs/:jobId/documents/:documentId` (app), `POST /api/operations/document.read` | `projects document.read` | `document_read` |
| `document.remove` | write | Job screen: Remove {name} on a document | sync `POST /api/jobs/:jobId/draft`, `POST /api/operations/document.remove` | `projects document.remove` | `document_remove` |
| `estimate.start` | write | Job screen: Start estimate | sync `POST /api/jobs/:jobId/draft`, `POST /api/operations/estimate.start` | `projects estimate.start` | `estimate_start` |
| `estimate.read` | read | Estimate screen: lines and Estimate Helper sidebar | `POST /api/operations/estimate.read` | `projects estimate.read` | `estimate_read` |
| `estimate.set_quantity` | write | Estimate screen: Quantity field | sync `POST /api/jobs/:jobId/draft`, `POST /api/operations/estimate.set_quantity` | `projects estimate.set_quantity` | `estimate_set_quantity` |
| `estimate.set_manual_cost` | write | Estimate screen: Manual cost field (Enter or Use manual cost) | sync `POST /api/jobs/:jobId/draft`, `POST /api/operations/estimate.set_manual_cost` | `projects estimate.set_manual_cost` | `estimate_set_manual_cost` |
| `estimate.reconnect` | write | Estimate Helper: Reconnect | sync `POST /api/jobs/:jobId/draft`, `POST /api/operations/estimate.reconnect` | `projects estimate.reconnect` | `estimate_reconnect` |
| `preview.read` | read | Preview screen: Proposal and Contract views | `POST /api/operations/preview.read` | `projects preview.read` | `preview_read` |

### The app's sync write

The app edits offline in the browser. It applies each edit with the same model functions locally, then syncs the whole snapshot through `POST /api/jobs/:jobId/draft`. That whole-snapshot write is the app's own route, recorded as a person with the history operation `app.sync_snapshot`. It is not a catalog operation, so agents cannot send it through the CLI, MCP or `POST /api/operations`; they use the single edits above, which enforce each rule as the change is made.

The app's routes keep the response shapes the app already reads, and they share the operation layer's rules:

- `POST /api/jobs/:jobId/draft` needs `baseRevision` (HTTP 428 `base_revision_required` when it is missing, 400 when it is not a whole number). The snapshot must have exactly the snapshot, document, draft and line fields, with customer fields of at most 500 characters. After the revision check (so a stale base is still a 409 conflict the app can recover from), it is checked against the saved job: the template must be known, each line's fixed values (name, unit, note, unit cost and markup) and the line list must be unchanged from the saved estimate, every amount must be within the stored range, a newly started estimate and newly listed documents need the customer name and site address, and every newly listed document must match bytes already stored on the local API. A refused snapshot answers 400 `invalid_snapshot` and saves nothing. A started estimate is an independent copy of its template: only a newly started estimate is compared with today's `template.json`, so a later template change never stops an earlier estimate from syncing.
- `POST /api/jobs` holds the first snapshot to the same rules. The same create again answers 200 with the saved job; a different create for an existing job answers 409 `job_exists`, also with the saved job, which the app compares with its own copy. The app's create carries no documents; their bytes are uploaded once the job exists. If the local API has lost the job (its data folder was wiped), the app's next upload or sync write meets 404 `unknown_job`; the app then creates the job again from its copy, uploads every document whose bytes are still in the browser, including ones the API had stored before, and sends the sync write.
- `POST /api/jobs/:jobId/documents` needs an existing job, strict base64 and at most 8 MB, and refuses a document ID already stored with different bytes (409 `document_id_exists`). The app uploads a document's bytes before the sync write that lists it.
- `GET /api/jobs/:jobId/documents/:documentId` runs the same integrity check as `document.read`.
- Every saved snapshot, from either side, stays under 512 KB of JSON and 200 documents (`job_too_large` otherwise), so no write can make a job larger than the app's 1 MB sync request.

When the API refuses the content of a sync write, the app does not resend that copy forever. It shows "The local API rejected the save" and queues the browser's current copy under a new op ID, so the person's next edit (or Retry) replaces it. A content refusal is any 400, 413 or 428, and any 409 other than a revision conflict, such as `details_required` when the site address was cleared before the write was sent. A revision conflict (`status: "conflict"`, `stale_base_revision`) keeps the conflict recovery with both copies.

The sync write is keyed like a catalog write: by the op ID plus a hash of the snapshot, the base revision and the actor. The same op ID with the same snapshot and base replays the saved answer; the same op ID with any difference answers 409 `rejected` / `op_id_content_mismatch` and saves nothing.

When the app opens a job, and when its tab is focused again, it reads the job from the local API. If the API has a newer saved revision, such as one an agent wrote, and the browser copy has nothing waiting to sync, the browser copy becomes that revision ("Synced to the local API, revision N"), and "Preview this saved revision" pins it. A browser copy with unsaved edits keeps them; its next sync shows the newer revision as a conflict with both copies. Typed input that is not in the draft yet, such as a manual cost not yet applied or a quantity that is not a whole number, also holds the refresh, so the text is never dropped; the tab checks again the next time it is focused. The tab that loads the newer revision tells the other tabs as itself, and a tab that finds the browser copy already newer than what it shows takes that copy, so no tab keeps showing an older revision as synced. The refresh is a compare-and-set against the browser copy it checked: if an edit is saved in the browser while the API is being read, the refresh is dropped rather than merged, and that edit's sync meets the newer revision as a conflict in the same way.

What an agent does differently, on purpose:

- **Attaching.** An agent attaches a document in one request. The app stores the file in the browser first and uploads it when it syncs.
- **Typed values.** An agent sends whole numbers: a quantity, or a manual cost in cents. The app reads quantity and dollar text, then calls the same model functions.
- **Preview.** An agent reads a preview of any saved revision. The app pins a preview of its current saved revision in the browser.

`npm test` checks this table. `server/operations.test.ts` runs every operation through the shared layer and holds the app's sync write to the same rules. `server/local-api.test.ts` covers the HTTP routes. `agent/agent.test.ts` runs one synthetic job end to end through the real CLI and through the MCP server over stdio, attaches and reads back an 8 MB document over real MCP stdio (and checks that a file one byte over and a message over 16 MiB are refused with the session still open), checks that between them they called every catalog operation, and compares each preview with the app's pinned preview of the same saved revision. It also runs the app's own sync code against the local API: an agent's writes reach the app's saved copy, and a refused sync write is replaced by the next edit.

## Adding a workflow

When Schedule, Draws or Billing ships, add each of its operations to `operations` in `server/operations.ts`, with its input schema, the app place it matches, and its app routes. The CLI, the MCP tool list, `GET /api/operations` and the coverage check in `agent/agent.test.ts` pick it up from there. Add its rows to a table here. A write to an existing record takes `baseRevision` and `requestId` and goes through `JobStore.apply`, so it inherits conflict, retry and actor handling.

## Limits

- No sign-in. The local API listens on 127.0.0.1 only, and the actor label is whatever the caller states. Production authentication is out of scope.
- Revision snapshots are kept from this change on. A job saved before it keeps its latest snapshot readable from its next write on; revisions older than that cannot be read back.
- `document.remove` takes a document off the job's list. Its stored bytes stay on the local API, as when a person removes it in the app. Earlier revisions still list it.
- `preview.read` returns packet data, not the rendered page. Some on-screen wording exists only in the app's Preview screen (`src/ui/PacketPreview.tsx`), such as the note that the excluded item, owner-paid permit and schedule are samples.
- One template, `rough-bid-starter`, ships today.
