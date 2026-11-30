# Agent operations

Anything a person can do in Projects, an agent can do too. Each shipped operation has one entry in the operation catalog, `server/operations.ts`. The local HTTP API, the `projects` CLI and the MCP server all run that entry through `runOperation`, so they share one set of rules:

- **Validation.** Inputs are checked against the catalog's input schema with no coercion. `"12"`, `1.5`, `true` and unknown fields are refused, `0` stays `0`, and `null` means "not known yet". Estimate edits then run the same model functions the app runs (`src/estimate/model.ts`). A whole-snapshot save is held to the same rules.
- **Optimistic concurrency.** Every write to an existing job needs `baseRevision`. If it is missing, the answer is `base_revision_required` (HTTP 428). If the job has moved on, the answer is `stale_base_revision` (HTTP 409) with `serverRevision`. Nothing is written in either case.
- **Idempotent retries.** Every write to an existing job takes a `requestId`. Sending the same request again with the same `requestId` returns the original saved result with `replayed: true`, and adds no revision, line or document. Reusing a `requestId` for a different request is refused with `request_id_reused` (HTTP 409). Retries are keyed by the request ID plus a hash of the operation, its inputs and the actor. The app's sync write is keyed by its op ID plus a hash of the snapshot, as before.
- **Actor history.** Every revision records who saved it: `{ "kind": "person" }` for the app, or `{ "kind": "agent", "label": "..." }` for the CLI and MCP server. It also records the catalog operation and the time. Revision 1 records who created the job. `job.read` returns the history, and `revision.read` returns the exact saved snapshot of any revision.
- **Record IDs.** The IDs are the app's own: the job ID, template line IDs such as `materials`, and document IDs. An agent's document ID defaults to `doc-<requestId>`.
- **Preview.** `preview.read` calls `buildPacket`, the same function the app's Preview screen uses, on the saved snapshot of the requested revision. For that revision its packet equals the one the app pins. Nothing is signed or sent. A job has no accepted or signed state in this slice.

## Running it

```sh
npm run api                                    # the local API on http://127.0.0.1:5199 (the only writer of data/)
npm run projects -- help                       # list operations
npm run projects -- help estimate.set_quantity # one operation's inputs
npm run projects -- catalog                    # the whole catalog as JSON
npm run projects -- job.read --jobId SYN-JOB-1
npm run projects -- estimate.set_quantity --jobId SYN-JOB-1 --baseRevision 4 --lineId exterior-doors --quantity 2
npm run projects -- document.attach --jobId SYN-JOB-1 --baseRevision 2 --file checks/fixtures/synthetic-plan.txt --mediaType text/plain
npm run mcp -- --actor-label "Estimating agent" # MCP server on stdio
```

The CLI prints the operation's JSON answer, `{ "ok": true, "operation", "result" }` or `{ "ok": false, "operation", "error": { "code", "message", "details"? } }`, on standard output. It exits 0 on success, 1 on a refusal and 2 when the command itself could not be read. A command that could not be read never reaches the API. A write left without `--requestId` gets a new one, which is shown in the answer. To retry the write, send it again with that `--requestId`. `--actor-label` (or `PROJECTS_ACTOR_LABEL`) names the agent in history. `--api` (or `PROJECTS_API`) must be a `http://127.0.0.1:<port>` address.

To register the MCP server with an MCP client, give it the command `node --experimental-strip-types agent/mcp-server.ts --actor-label "<agent name>"` and the working directory of this repository. Each tool returns the same JSON answer as `structuredContent` and as text, and sets `isError` on a refusal. Read tools carry `readOnlyHint`.

Both the CLI and the MCP server go through the local API rather than opening `data/` themselves, so the API stays the single writer of the job store. Use Node 24.

## Parity checklist: Estimate

| Operation | Access | In the app | HTTP API | CLI | MCP tool |
| --- | --- | --- | --- | --- | --- |
| `template.read` | read | Job screen: Start estimate uses this template | `POST /api/operations/template.read` | `projects template.read` | `template_read` |
| `job.create` | write | Home screen: New job | `POST /api/jobs` (app), `POST /api/operations/job.create` | `projects job.create` | `job_create` |
| `job.read` | read | Opening the job | `GET /api/jobs/:jobId` (app), `POST /api/operations/job.read` | `projects job.read` | `job_read` |
| `revision.read` | read | Draft status "Saved revision N" | `POST /api/operations/revision.read` | `projects revision.read` | `revision_read` |
| `job.update_details` | write | Job screen: Customer name, phone, site address | sync `POST /api/jobs/:jobId/draft`, `POST /api/operations/job.update_details` | `projects job.update_details` | `job_update_details` |
| `document.attach` | write | Job screen: Plans and documents picker | sync `POST /api/jobs/:jobId/documents` + `/draft`, `POST /api/operations/document.attach` | `projects document.attach --file <path>` | `document_attach` |
| `document.read` | read | Job screen: Open on a document | `GET /api/jobs/:jobId/documents/:documentId` (app), `POST /api/operations/document.read` | `projects document.read` | `document_read` |
| `document.remove` | write | Job screen: Remove on a document | sync `POST /api/jobs/:jobId/draft`, `POST /api/operations/document.remove` | `projects document.remove` | `document_remove` |
| `estimate.start` | write | Job screen: Start estimate | sync `POST /api/jobs/:jobId/draft`, `POST /api/operations/estimate.start` | `projects estimate.start` | `estimate_start` |
| `estimate.read` | read | Estimate screen: lines and Estimate Helper sidebar | `POST /api/operations/estimate.read` | `projects estimate.read` | `estimate_read` |
| `estimate.set_quantity` | write | Estimate screen: Quantity field | sync `POST /api/jobs/:jobId/draft`, `POST /api/operations/estimate.set_quantity` | `projects estimate.set_quantity` | `estimate_set_quantity` |
| `estimate.set_manual_cost` | write | Estimate screen: Manual cost field | sync `POST /api/jobs/:jobId/draft`, `POST /api/operations/estimate.set_manual_cost` | `projects estimate.set_manual_cost` | `estimate_set_manual_cost` |
| `estimate.reconnect` | write | Estimate Helper: Reconnect | sync `POST /api/jobs/:jobId/draft`, `POST /api/operations/estimate.reconnect` | `projects estimate.reconnect` | `estimate_reconnect` |
| `preview.read` | read | Preview screen: Proposal and Contract views | `POST /api/operations/preview.read` | `projects preview.read` | `preview_read` |
| `job.save_snapshot` | write | Background sync of every app edit | `POST /api/jobs/:jobId/draft` (app), `POST /api/operations/job.save_snapshot` | `projects job.save_snapshot` | `job_save_snapshot` |

The app edits offline in the browser. It applies each edit with the same model functions locally, then syncs the whole snapshot through `POST /api/jobs/:jobId/draft`. On the server that route runs the same snapshot check and the same revisioned store write (`JobStore.apply`) as `job.save_snapshot`, and records the change as a person. The app's routes keep the response shapes the app already reads.

What an agent does differently, on purpose:

- **Attaching.** An agent attaches a document in one request. The bytes are stored, read back and checked by length and SHA-256 before the revision is saved. The app stores the file in the browser first and uploads it when it syncs.
- **Typed values.** An agent sends whole numbers: a quantity, or a manual cost in cents. The app reads quantity and dollar text, then calls the same model functions.
- **Preview.** An agent reads a preview of any saved revision. The app pins a preview of its current saved revision in the browser.

`npm test` checks this table. `server/operations.test.ts` runs every operation through the shared layer. `server/local-api.test.ts` covers the HTTP routes. `agent/agent.test.ts` runs one synthetic job end to end through the real CLI and through the MCP server over stdio, checks that between them they called every catalog operation, and compares each preview with the app's pinned preview of the same saved revision.

## Adding a workflow

When Schedule, Draws or Billing ships, add each of its operations to `operations` in `server/operations.ts`, with its input schema, the app place it matches, and its app routes. The CLI, the MCP tool list, `GET /api/operations` and the coverage check in `agent/agent.test.ts` pick it up from there. Add its rows to a table here. A write to an existing record takes `baseRevision` and `requestId` and goes through `JobStore.apply`, so it inherits conflict, retry and actor handling.

## Limits

- No sign-in. The local API listens on 127.0.0.1 only, and the actor label is whatever the caller states. Production authentication is out of scope.
- Revision snapshots are kept from this change on. A job saved before it can read back only its latest revision.
- `document.remove` takes a document off the job's list. Its stored bytes stay on the local API, as when a person removes it in the app. Earlier revisions still list it.
- One template, `rough-bid-starter`, ships today.
