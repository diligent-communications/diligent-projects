# Schedule

The Schedule workflow: a pure date engine, a revisioned server store with an operation catalog, an offline draft for phones, and the spreadsheet and calendar screens.

## Files

| File | What it holds |
| --- | --- |
| `model.ts` | Types, date-only workday math (`YYYY-MM-DD`, Monday to Friday, whole UTC day numbers, so no time zone shift), `localToday`, document validation. |
| `engine.ts` | `applyScheduleEdit`: every change as one JSON `ScheduleEdit`. Recalculation, cycle checks, the tentative rule, summaries. |
| `templates.ts` | Frozen synthetic `house-build-starter` template and `startFromTemplate`. |
| `calendar.ts` | Read-only month projection: Monday-to-Sunday rows, markers, undated tasks. |
| `offline-draft.ts` | Device copy, queued save, conflict, refusal and unknown-outcome handling. |
| `storage.ts` | Device storage (`localStorage`, memory fallback): drafts survive reload; a draft left `sending` reloads as `uncertain`; unreadable entries are set aside; other tabs are followed, including the time a save was marked `sending`. |
| `sync.ts` | One sync step over a host-supplied transport (`schedule.save` and `schedule.read`): check-then-retry, then send. `createScheduleSyncController` drives the steps with real backoff timers, takes over another tab's stale `sending`, and reads for a newer revision on reconnect. |
| `sheet-input.ts` | What the sheet does with typed text: full dates only, blank lag refused, new task IDs, and what Unpin, a predecessor or lag change, or clearing the job start will move before it does. |
| `ScheduleScreen.tsx`, `ScheduleCalendar.tsx`, `schedule.css` | Sheet and calendar UI, Start schedule, Pin/Unpin, add, rename and remove. |
| `ScheduleWorkspace.tsx` | The screen with its device draft, sync, conflict recovery (Keep my copy / Use saved copy) and refusal recovery (Send again / Use saved copy). |
| `preview.html`, `preview.tsx` | Development preview with synthetic data and a fake server (`/src/schedule/preview.html` on the Vite dev server, `?empty` to start from a template). Not in the production build. |
| `tsconfig.schedule-tests.json` | Type-checks the Schedule tests and `server/schedule-*` until they join the root test config. |
| `../../server/schedule-store.ts` | Revisioned store, `schedules.json`, one schedule per job. |
| `../../server/schedule-operations.ts` | Operation catalog and `runScheduleOperation`. |

## Rules

- **Start and finish.** A task without a predecessor starts on the job start date (the next workday if it falls on a weekend) plus its lag. A task with a predecessor starts the next workday after the predecessor's finish, plus lag; negative lag overlaps. Finish counts the start as day 1, then each later workday.
- **scheduleMode.** `dependency` follows the rules above. `pinned` holds a firm `pinnedStart`, which may be a weekend for explicit weekend work. Moving Start pins the task. On the sheet, Pin fixes the current start, and Unpin or changing After or lag returns the task to following its predecessor (a person changing what a task follows wants it to follow that). Each says first what will move and which confirmed tasks, downstream included, will turn tentative, and waits for Apply. Releasing a pin through After or lag always asks first, even when the date stays the same for now. A lag edit uses the predecessor showing in the picker, and a new pick drops any open prompt. A typed lag waiting on a prompt stays in the lag field and carries across a new pick, so Apply uses it rather than the saved lag. A date field holding a full, changed date shows a Save button under it (never beside it, so the whole date stays readable) for a phone picker that closes with the field still focused. Picking a predecessor applies only on Enter, leaving the picker or Apply, never while arrowing through the list. Agent link edits must name `scheduleMode` explicitly so a firm date is never released by accident, and leaving out `predecessorTaskId` keeps the current predecessor (send `null` to unlink).
- **Confirmation.** `assignedContact` and `confirmed` are separate. Confirming records `confirmedForStart`, the exact start confirmed. A task stays confirmed only while its start equals that date, so any move (itself, upstream, a device sync or an agent's whole-document save) keeps the contractor and makes it tentative until it is confirmed for the new date. An undated task is never confirmed. Changing only the duration or finish leaves that task confirmed, but any downstream task that moves becomes tentative. Confirmation belongs to the assigned contractor: confirming also records `confirmedForContact`, and assigning a different contractor or clearing it (by the assign edit or a whole-document save) makes the task tentative until the new contractor confirms. The sheet's Needs confirmation filter shows only the dated open tasks still to confirm.
- **Finish.** A finish must be a workday (or the same day as a one-day weekend start). A weekend finish is refused with `finish_not_workday` rather than stored as a different date.
- **Sheet fields.** Fields commit on Enter or leaving the field, never while typing, and only complete values: a date needs month, day and a 4-digit year; blank lag or duration is refused, never read as 0. Text that was not saved stays in its field, marked, with its own message until fixed or put back. Job start is cleared only with its Clear button.
- **Phone Start.** The quick date control is Start. Finish is recalculated from the current duration. Duration and finish can still be edited separately.
- **Loops.** A link that would create a loop is refused with `dependency_cycle` and the loop path. Nothing changes.
- **Calendar.** A solid dot means confirmed and `?` means tentative. A day shows up to three markers and `+N` for the rest; when it has any tentative work, a `?` is always among the three, on phones too. Browsing never writes.
- **Offline.** Device edits are never silently replaced. After a save with an unknown outcome, the app reads the server first. If the save already landed, it adopts the server copy and does not send again. It retries with the same `requestId` only when the server is still on the same base revision. Any other result is treated as a conflict. Edits made while a save is pending are combined into the next save. A `requestId` is bound to one body: once sent, a different body gets a new `requestId`. A refused save ends on the next edit or Send again, with a new `requestId`. Drafts are kept on the device across reloads; a draft left `sending` comes back `uncertain` and the server is read first. A conflict shows what differs, including each side's predecessor and lag, and waits for Keep my copy (which replaces the saved copy whole, undoing changes made only there) or Use saved copy. A refused save offers Send again or Use saved copy. A schedule started on the device is created by its first save with `baseRevision` 0. A device copy with no unsent edits (`synced`) takes any newer saved revision: on load, when the host passes a newer one, and on reconnect, focus or Check now. A failed read or save retries on a timer, 2s, 4s, 8s, then every 15s; the status says it will retry only while that timer is set, and reconnect, focus or Check now runs at once. A copy taken from the server (on load or when a newer one arrives) is written to the device at once, so a schedule that was only viewed still opens after an offline reload. When the host could not read the server (`serverState="unknown"`) and the device has no copy, the screen says the schedule could not be reached and offers Check again, never Start schedule; reconnect and focus read the server too. A damaged device draft is set aside; if it cannot be copied aside, it is left in place, the notice says so, and nothing is written over it until it can be moved. A save another tab left `sending` is trusted for 30 seconds (the tab may still be waiting for the answer); after that, or on Check now, this tab treats it as unknown and reads the server first.

## Operations

`schedule.templates`, `schedule.read`, `schedule.calendar` (reads); `schedule.start` (create, idempotent by `requestId`); revisioned writes `schedule.anchor.set`, `schedule.task.start`, `.duration`, `.finish`, `.link`, `.mode`, `.confirmation`, `.assign`, `.completion`, `.rename`, `.add`, `.remove`, and `schedule.save` (the whole document, used for device sync).

Each revisioned write needs `baseRevision`. If it is missing, the API returns `base_revision_required` (428). A stale revision returns `stale_base_revision` (409). Every write also needs a `requestId`: repeating a request with the same content replays the saved result, and reusing a `requestId` for different content returns `request_id_reused` (409). History records the actor (`{ kind: 'person' | 'agent', label? }`, the Estimate catalog's shape; anything else is refused), the operation and the time. `schedule.anchor.set` takes `anchorDate: null` to clear the job start. `schedule.save` accepts only the exact document fields, refuses empty task names and confirmed undated tasks, and reports in `moves[]` against the saved revision. Store lookups use own properties only, so IDs such as `constructor` are ordinary IDs.

## Not wired yet

This first pass leaves out the app shell (`JobApp`), the HTTP route and the shared CLI/MCP catalog. Those come after the Estimate agent-access catalog merges. To wire them:

1. Register `scheduleOperations` in the shared catalog. The definitions use the same shape. Its context will need a `ScheduleStore` (create it beside the job store in the same data directory) and `today`.
2. Before `schedule.start`, check that the job exists in the job store.
3. Add the Schedule test files (`src/schedule/*.test.ts`, `server/schedule-operations.test.ts`) to `npm test` and `tsconfig.test.json`. `npm test` runs an explicit list of files, so CI does not run them yet; run them with `node --experimental-strip-types --test src/schedule/*.test.ts server/schedule-*.test.ts` and `npx tsc -p src/schedule/tsconfig.schedule-tests.json`.
4. Render `ScheduleWorkspace` in `JobApp` with a `ScheduleTransport` over the HTTP `schedule.save` and `schedule.read` routes (a lost answer must reject, so it is treated as unknown).
5. Document the operations in `docs/AGENT_OPERATIONS.md`.

Holidays are not modeled. Workdays are Monday to Friday.
