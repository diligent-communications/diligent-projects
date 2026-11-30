# Schedule

The Schedule workflow: a pure date engine, a revisioned server store with an operation catalog, an offline draft for phones, and the spreadsheet and calendar screens.

## Files

| File | What it holds |
| --- | --- |
| `model.ts` | Types, date-only workday math (`YYYY-MM-DD`, Monday to Friday, whole UTC day numbers, so no time zone shift), `localToday`, document validation. |
| `engine.ts` | `applyScheduleEdit`: every change as one JSON `ScheduleEdit`. Recalculation, cycle checks, the tentative rule, summaries. |
| `templates.ts` | Frozen synthetic `house-build-starter` template and `startFromTemplate`. |
| `calendar.ts` | Read-only month projection: Monday-to-Sunday rows, markers, undated tasks. |
| `offline-draft.ts` | Device copy, queued save, conflict and unknown-outcome handling. |
| `ScheduleScreen.tsx`, `ScheduleCalendar.tsx`, `schedule.css` | Sheet and calendar UI. |
| `preview.html`, `preview.tsx` | Development preview with synthetic data (`/src/schedule/preview.html` on the Vite dev server). Not in the production build. |
| `../../server/schedule-store.ts` | Revisioned store, `schedules.json`, one schedule per job. |
| `../../server/schedule-operations.ts` | Operation catalog and `runScheduleOperation`. |

## Rules

- **Start and finish.** A task without a predecessor starts on the job start date (the next workday if it falls on a weekend) plus its lag. A task with a predecessor starts the next workday after the predecessor's finish, plus lag; negative lag overlaps. Finish counts the start as day 1, then each later workday.
- **scheduleMode.** `dependency` follows the rules above. `pinned` holds a firm `pinnedStart`, which may be a weekend for explicit weekend work. Moving Start pins the task. In the sheet, editing After or lag sets `dependency`, which releases a pin. Agent link edits must name `scheduleMode` explicitly so a firm date is never released by accident.
- **Confirmation.** `assignedContact` and `confirmed` are separate. When a confirmed task's start changes, whether it moves itself or an upstream task moves it, it keeps its contractor and becomes tentative. Changing only the duration or finish leaves that task confirmed, but any downstream task that moves becomes tentative.
- **Phone Start.** The quick date control is Start. Finish is recalculated from the current duration. Duration and finish can still be edited separately.
- **Loops.** A link that would create a loop is refused with `dependency_cycle` and the loop path. Nothing changes.
- **Calendar.** A solid dot means confirmed and `?` means tentative. Browsing never writes.
- **Offline.** Device edits are never silently replaced. After a save with an unknown outcome, the app reads the server first. If the save already landed, it adopts the server copy and does not send again. It retries with the same `requestId` only when the server is still on the same base revision. Any other result is treated as a conflict. Edits made while a save is pending are combined into the next save.

## Operations

`schedule.templates`, `schedule.read`, `schedule.calendar` (reads); `schedule.start` (create, idempotent by `requestId`); revisioned writes `schedule.anchor.set`, `schedule.task.start`, `.duration`, `.finish`, `.link`, `.mode`, `.confirmation`, `.assign`, `.completion`, `.rename`, `.add`, `.remove`, and `schedule.save` (the whole document, used for device sync).

Each revisioned write needs `baseRevision`. If it is missing, the API returns `base_revision_required` (428). A stale revision returns `stale_base_revision` (409). Every write also needs a `requestId`: repeating a request with the same content replays the saved result, and reusing a `requestId` for different content returns `request_id_reused` (409). History records the actor (`person` or `agent`), the operation and the time.

## Not wired yet

This first pass leaves out the app shell (`JobApp`), the HTTP route and the shared CLI/MCP catalog. Those come after the Estimate agent-access catalog merges. To wire them:

1. Register `scheduleOperations` in the shared catalog. The definitions use the same shape. Its context will need a `ScheduleStore` (create it beside the job store in the same data directory) and `today`.
2. Before `schedule.start`, check that the job exists in the job store.
3. Add the Schedule test files to `npm test` and `tsconfig.test.json`. `npm test` runs an explicit list of files, so these tests do not run yet.
4. Add a Schedule screen to `JobApp` and sync it with `offline-draft.ts` through `schedule.save`.
5. Document the operations in `docs/AGENT_OPERATIONS.md`.

Holidays are not modeled. Workdays are Monday to Friday.
