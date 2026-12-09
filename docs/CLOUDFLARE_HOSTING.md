# Cloudflare Hosting Architecture & Vertical Slice Plan

Diligent Projects targets **Cloudflare** as its canonical hosted runtime so the shared Windows and Android installable web app works with no local server or PC dependency. This repository contains only open-source application code, synthetic fixtures, and generic configuration templates — never real business profiles, customer records, approved legal wording, credentials, or account IDs.

## 1. Checked-In Codebase Inventory

| Boundary | Local Node Listener (`server/`) | Browser / App (`src/`, `public/`) | Cloudflare Hosted Slice 1 (`cloudflare/`) |
| --- | --- | --- | --- |
| **HTTP API & shared catalog** | `server/local-api.ts` serves `/api/jobs`, `/api/jobs/:id`, `/api/jobs/:id/draft`, `/api/jobs/:id/documents`, `/api/operations/*`, `/api/backup`, `/api/device-page/*`, `/api/device-pairing/handoff` over `server/operations.ts`. | `src/jobs/sync.ts`, `src/jobs/list.ts`, `src/ui/NewJobDialog.tsx`, `src/draws/http-transport.ts`, `src/schedule/http-transport.ts`, `src/billing/http-transport.ts`, `src/theme/appearance.ts` call relative `/api/*` paths on the app's own origin. | `cloudflare/worker.ts` + `cloudflare/workspace-handler.ts` serve the built Vite SPA via Workers Static Assets (`ASSETS`) and run enabled `/api/operations/*` and app snapshot routes through the **exact shared catalog workflows** (`server/job-workflow.ts`, `server/estimate-workflow.ts`, `server/draws-read.ts`, `server/schedule-workflow.ts`, `server/theme-workflow.ts`) using small runtime ports (`server/runtime-ports.ts`) and a narrow `HOSTED_OPERATION_ALLOWLIST`. |
| **Authoritative persistence** | Single-process Node listener holding an OS lock (`server/store-owner.ts`) over local JSON files (`jobs.json`, `schedules.json`, `draws.json`, `billing.json`, `documents.json`, `theme.json`, `device-edits.json`) replaced via staged renames (`server/jobs-stage.ts`). | IndexedDB (`src/jobs/browser-store.ts`) stores offline job records and pending attachment bytes; `localStorage` holds offline Draws/Schedule drafts and device UI preferences; `BroadcastChannel` syncs open tabs. | One SQLite-backed Durable Object per workspace (`ProjectsWorkspaceDO`, `cloudflare/workspace-store.ts`) implementing `JobStore` and `ScheduleStorePort` over `ctx.storage.sql` + `ctx.storage.transactionSync()`. |
| **Original-file & document custody** | Content-verified files on local disk (`documents/`, `bill-documents/`, `papers/`, `logos/`, `approved-forms/`) with SHA-256 verification and immutable document IDs. | Uploads document bytes to `/api/jobs/:id/documents` before listing the document in `/api/jobs/:id/draft`; downloads from `/api/jobs/:id/documents/:docId`. | Private Cloudflare **R2** bucket (`PROJECTS_FILES`, no public access) using write-once conditional `put(..., { onlyIf: { etagDoesNotMatch: '*' } })`, SHA-256 metadata in DO SQLite, and verified readback on every download. |
| **Restart & recovery** | `server/listen.ts` runs 12 stage-recovery sweeps plus cross-file catch-up (`catchUpDrawInvoices`, `catchUpInvoicePapers`, `catchUpProposalPapers`) because local JSON stores are separate files. | `public/sw.js` caches the app shell, manifest, icons, grid assets, and theme boot script; `/api/*` bypasses service-worker caching. | DO SQLite commits each revision and its idempotency journal atomically in one `transactionSync()`, eliminating JSON temp-file stages and cross-file split-brain. |
| **Identity, auth & agent routes** | Loopback-only (`127.0.0.1`) `Host`/`Origin` check (`loopbackRejection`). `agent/client.ts` accepts only `http://127.0.0.1:<port>` for CLI/MCP. | `src/ui/HostedAuthGate.tsx` probes `GET /api/auth/session`: passes straight through on local `404` or authenticated Cloudflare Access sessions, prompts for Cloudflare Access sign-in when unauthenticated, and preserves offline draft access on previously signed-in devices. | Fail-closed **Cloudflare Access** auth (`cloudflare/auth.ts`): RS256 JWKS JWT verification (`Cf-Access-Jwt-Assertion` / `CF_Authorization`) against `${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`, `OWNER_EMAILS` allowlist, and same-origin CSRF checks. No network passphrase login route exists. |

## 2. Cloudflare Platform Choices (Official Docs Basis)

1. **Workers Static Assets (`assets` binding with `not_found_handling: "single-page-application"` and `run_worker_first: ["/api/*"]`)**
   - Serves the existing Vite PWA (`dist/`, `manifest.webmanifest`, `sw.js`, icons, and `public/_headers` CSP) and the API from **one origin** on Windows and Android with no CORS complexity.
   - Co-locates the SPA with first-class SQLite Durable Objects and R2 bindings in one Worker deployment.
2. **Per-Workspace SQLite-Backed Durable Object (`new_sqlite_classes: ["ProjectsWorkspaceDO"]`) over D1 for Canonical State**
   - **Why DO SQLite instead of D1 for canonical writes:** D1 prohibits explicit `BEGIN`/`COMMIT` transactions and limits `db.batch()` to pre-built static statements without conditional domain validation between read and write, and caps row size at 2 MB (Free tier 500 MB/DB). A SQLite Durable Object co-locates single-threaded compute with an embedded SQLite database (up to 10 GB per object, 8 MB max row/blob, available on both Workers Free and Paid plans, hibernates with zero idle duration billing) and exposes synchronous `ctx.storage.transactionSync()`.
   - Because `JobStore` and Projects' shared domain rules (`src/jobs/revision.ts`, `src/estimate/model.ts`, `server/estimate-workflow.ts`) are synchronous, every validation check, lock check, revision bump, and idempotency journal insert executes inside **one ACID SQLite transaction** with zero `await` points.
   - One Durable Object per workspace (`idFromName(workspaceId)`) avoids a global multi-tenant bottleneck while giving each workspace strict linearizable single-writer consistency.
3. **Private Cloudflare R2 Bucket (`PROJECTS_FILES`) for Original Files & Frozen PDFs**
   - Free tier includes 10 GB-month storage, 1M Class A writes/month, 10M Class B reads/month, and $0 egress.
   - Kept strictly private (no public domain/bucket policy). Every read passes through the authenticated Worker, which verifies owner access and recomputes SHA-256 before returning bytes with `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Content-Disposition: attachment`.
4. **Cloudflare Access as the Sole Remote Sign-In Mode (`cloudflare/auth.ts`)**
   - Verifies `Cf-Access-Jwt-Assertion` (or `CF_Authorization` cookie) with Web Crypto RS256 against `${CF_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs` (cached JWKS with key-rotation retry on unseen `kid`), checking `iss`, `aud`, `exp`, `nbf`, and allowlisted `OWNER_EMAILS`.
   - **Fail closed:** If `OWNER_EMAILS`, `CF_ACCESS_TEAM_DOMAIN`, or `CF_ACCESS_AUD` is absent or invalid, all `/api/*` endpoints return HTTP `503 auth_not_configured`. Unauthenticated requests return `401 unauthorized`; authenticated non-owners return `403 forbidden`. Non-GET requests to `/api/auth/session` return `405 method_not_allowed` so no network passphrase login exists in deployed scripts.
   - Because PBKDF2 passphrase derivation is not present in the Worker, remote sign-in adds no password-hashing CPU load on the Workers Free plan.

## 3. Transaction Boundaries: Replay & Conflicting Edits

### 3.1 Revisioned Job & Estimate Saves (Implemented in Slice 1)

Every write (`POST /api/jobs`, `POST /api/jobs/:jobId/draft`, and revisioned `POST /api/operations/*` calls) executes synchronously inside `ctx.storage.transactionSync()`:

1. **Idempotency replay check first:** Query `job_operations` by `(job_id, op_id)`.
   - Same `op_id` + identical `content_hash` -> return the original `AcceptedAck` (`revision: N`, `replayed: true`) with zero database writes. A client retrying after a lost response or reconnect never creates duplicate revisions.
   - Same `op_id` + different `content_hash` -> return `409 op_id_content_mismatch` with zero writes.
2. **Optimistic concurrency check:** Compare `jobs.revision` against `baseRevision`.
   - Mismatch -> return `409 stale_base_revision` (`status: "conflict"`, `serverRevision`, `prior` snapshot) with zero writes, preserving the caller's local draft for conflict recovery.
3. **Shared catalog validation & lock rules:** Run the exact shared workflow (`server/estimate-workflow.ts`, `server/estimate-lock-core.ts`, `src/estimate/model.ts`) through runtime ports (`server/runtime-ports.ts`). Any `OperationFailure` throws and automatically rolls back the SQLite transaction.
4. **Atomic commit:** `UPDATE jobs`, `INSERT INTO job_revisions`, and `INSERT INTO job_operations` commit together in one SQLite transaction.
5. **Document custody ordering:** Original file bytes are validated and written write-once to R2 (`onlyIf: { etagDoesNotMatch: '*' }`) before committing the `job_documents` metadata row in DO SQLite; a later snapshot sync checks `job_documents` synchronously inside `transactionSync()`. Reusing a document ID with different bytes, name, or media type is refused with `409 document_id_exists`.
   - Local `workerd` R2 (Miniflare) verifies `onlyIf: { etagDoesNotMatch: '*' }` write-once refusal and restart durability locally; remote Cloudflare R2 edge verification should still be executed once an isolated synthetic preview deployment is authorized.

### 3.2 One Invoice Per Draw Through Replay & Competing Edits (Slice 2 Contract)

When Draws and Billing move into the same per-workspace `ProjectsWorkspaceDO` SQLite database (`draws_books`, `draws_journal`, `billing_invoices`, `billing_settings`, `billing_journal`), `draws.issue_draw` replaces the local two-file (`draws.json` + `billing.json`) catch-up flow with a single atomic SQLite transaction:

1. **Pre-transaction frozen PDF preparation (outside `transactionSync`):** Render the deterministic Draw packet and Invoice PDF bytes, hash them (`sha256`), and write them idempotently to private R2 under `<workspaceId>/papers/<sha256>.pdf` with `{ onlyIf: { etagDoesNotMatch: '*' } }`.
2. **Single atomic `transactionSync()` commit:**
   - Check `draws_journal` for `requestId`: an exact replay returns the already-issued Draw, invoice ID, invoice number, and frozen PDF digest without allocating a second number. Reusing `requestId` with different inputs returns `409 request_id_reused`.
   - Check `draws_books.revision === baseRevision`: a competing edit returns `409 stale_base_revision` and rolls back.
   - Verify no held billing, complete required waiver wording, and no existing non-void invoice for `(job_id, draw_id)` — backed by a database-enforced partial unique index:
     ```sql
     CREATE UNIQUE INDEX IF NOT EXISTS idx_live_draw_invoice
       ON billing_invoices(source_job_id, source_draw_id)
       WHERE kind = 'draw' AND status != 'void';
     ```
   - Allocate the single workspace-wide sequential invoice number (`billing_settings.next_number`) under `UNIQUE(invoice_number)` and `UNIQUE(sequence_number)` constraints on `billing_invoices`.
   - Atomically update `draws_books`, insert the single `billing_invoices` row, advance `billing_settings.next_number`, and insert the `draws_journal` receipt.
3. **Guarantees:** Two simultaneous `draws.issue_draw` requests (even with *different* `requestId`s), a retry after client disconnect, or a DO cold restart can produce **at most one live invoice and one invoice number per Draw**, with zero split-brain window and no lost invoice write. Voiding an issued invoice sets `status = 'void'` (preserving the number and frozen PDF forever) and reopens the Draw so a corrected reissue receives the next sequential number pointing to `replacesInvoiceId`.

## 4. Local Wrangler Verification & Isolated Synthetic Preview Setup

### Local Cloudflare Runtime Proof (No Local Node API Required)

1. Build the shared web app:
   ```sh
   npm run build
   ```
2. Start the local Cloudflare `workerd` runtime with persistent local DO SQLite + R2 state:
   ```sh
   wrangler dev --local --persist-to .wrangler/proof-state --port 8787
   ```
   Without Cloudflare Access vars configured, `/api/auth/session` and all `/api/*` routes fail closed with HTTP `503 auth_not_configured`. With synthetic `OWNER_EMAILS`, `CF_ACCESS_TEAM_DOMAIN`, and `CF_ACCESS_AUD` in gitignored `.dev.vars`, unauthenticated `/api/*` requests fail closed with `401 unauthorized`, and stopping/restarting `wrangler dev` against the same `--persist-to` directory proves DO SQLite + R2 durability across Worker restarts with zero Node API process running.

### Isolated Synthetic Preview (Requires Authorized Cloudflare Scope & Review Gate)

Before deploying an isolated synthetic preview to an authorized Cloudflare account (keeping legacy/production Workers, D1 databases, KV namespaces, and R2 buckets strictly untouched):

1. Create an isolated preview R2 bucket (never reuse a production bucket):
   ```sh
   wrangler r2 bucket create diligent-projects-preview-files
   ```
2. Configure Cloudflare Access preview secrets interactively (never in `wrangler.jsonc` or git):
   ```sh
   wrangler secret put OWNER_EMAILS --env preview
   wrangler secret put CF_ACCESS_TEAM_DOMAIN --env preview
   wrangler secret put CF_ACCESS_AUD --env preview
   ```
3. Attach a Cloudflare Access application policy in Zero Trust matching the preview Worker URL and allowlisted owner identity.
4. Deploy only the isolated preview Worker:
   ```sh
   npm run build
   wrangler deploy --env preview
   ```
5. Verify `/api/health`, unauthenticated `401` refusal, signed-in Cloudflare Access synthetic job/Estimate save, page reload reopen, and private R2 write-once document roundtrip (including conditional collision refusal on real remote R2) on the preview URL before any production binding or real-data authorization is requested.

### Private source approval release and rollback

`PRIVATE_SOURCE_APPROVAL` (see `docs/AGENT_OPERATIONS.md`, "Private source approval") is a Worker secret, set only through an authorized release and never in `wrangler.jsonc` or git. Cloudflare creates a new Worker version whenever a secret changes. A version captures the Worker's code, bindings and settings, and secrets are a kind of binding. A rollback can select any of the 100 most recent versions. While a deployment propagates, locations can serve different versions ([versions and deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/), [secrets](https://developers.cloudflare.com/workers/configuration/secrets/), [rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)). The published docs do not say that a rollback leaves a newer secret value in place. Until that is proven on the target, treat every earlier version that carried an enabled value as able to grant its older authority again. The workspace's SQLite and R2 hold nothing that can tell an older enabled value from a current one, so this is a release procedure, not a storage check.

- **Off is the default and the only rollback target.** A known-off version is one whose exact version ID has been verified to carry no `PRIVATE_SOURCE_APPROVAL` and no `CONTRACT_CONVERTER` binding. It runs this build or later, with the same Durable Object class and migrations. Record that version ID with the release checkpoint before any value is enabled.
- **Enable or rotate.** Upload a new version whose value has a `generation` higher than any value installed before. A changed Agreement or Notice tuple always needs a new generation, and a new approval ID is preferred. Deploy it at 100%, never as a gradual split, then load the exact approved set under it. Receipts and versions from earlier generations are not reused.
- **Revoke.** First close intake: deploy a value without `intake`, or the known-off version. Let in-flight requests drain. Then deploy the known-off version, or a value without `render`. Do not declare revocation until a signed owner reads back on the real target:
  - `documents.template_status` shows no `privateApproval` (off), or `intake: false` and `render: false`;
  - the operations catalog has no `paper.contract`;
  - a `paper.contract` probe is refused.
- **Roll back.** Never select an earlier version that carried an enabled value, even one that was current minutes ago. Never leave such a version serving in a gradual deployment. Roll back only to the recorded known-off version, then repeat the revocation readback.
- **Custody is separate.** Changing Worker code or configuration never restores or deletes SQLite or R2 custody. Versions admitted under earlier approvals stay as history and do not render under a later approval. Recovery uses the paired backup of SQL versions, receipts and R2 objects.

Local evidence covers one fixed workspace storage under an old enabled value, a rotated value and off (`cloudflare/private-source-approval.test.ts`). Still to be proven on the target, in its own approved scope: whether a rollback restores the selected version's secret, how long old isolates and Durable Objects keep serving, and that an earlier enabled version is never selected.

## 5. Next Vertical Slices Roadmap (Shared Catalog via Runtime Ports)

Each later slice **shares the existing catalog workflow definitions** (`server/*-workflow.ts`) by implementing concrete Durable Object SQLite + R2 runtime ports (`server/runtime-ports.ts`) and expanding `HOSTED_OPERATION_ALLOWLIST` in `cloudflare/hosted-operations.ts` — never by copying operation schemas or handler bodies.

| Slice | Scope | Shared Catalog & Storage Ports |
| --- | --- | --- |
| **Schedule (Implemented on DO SQLite)** | Shared `server/schedule-workflow.ts` wired over `ScheduleStorePort` in `ProjectsWorkspaceDO` (`schedules`, `schedule_revisions`, `schedule_requests` tables), feeding `schedule.*` operations and `preview.read` dated schedules from the one canonical workspace. | Single-transaction Schedule create/edit/save with revision conflict checks, idempotent `requestId` replay, quick Start date pins, confirmed/tentative invalidation, and finished tasks staying put. |
| **Next: Draws, Estimate Lock & Billing Issuance** | Wire the shared `draws`, `billing`, `contract`, and `paper` workflows over SQLite Durable Object + R2 store ports (`DrawsStore`, `BillingStore`, frozen PDF custody in R2 `papers/<sha256>.pdf`) and add their operations to `HOSTED_OPERATION_ALLOWLIST`. | Single-transaction Draw + sequential Invoice issuance (`idx_live_draw_invoice`), Estimate lock/audited unlock, owner-item adjustments, Contingency & customer draws, frozen Proposal/Contract/Draw/Invoice PDF custody in R2, void-and-reissue. |
| **Next: Assets/Vendor Bills, Settings & Approved Private Forms** | Wire the shared `documents`, `theme` custom writes, and `backup` workflows over DO SQLite + R2 ports (vendor bill attachments in R2, business logo in R2, approved forms/wording, custom themes, downloadable workspace backup export) and add them to `HOSTED_OPERATION_ALLOWLIST`. | Private live business profile, letterhead logo, Washington contract terms, and statutory notices remain strictly outside this public repo and are loaded into the authenticated workspace's private DO SQLite + R2 store through audited Settings/agent operations. |
| **Slice 4: Hosted Offline Sync & Remote Agent Access** | Harden IndexedDB offline queue & conflict recovery against hosted session expiry (`401` pauses sync cleanly without dropping offline drafts or triggering content-rejection churn), verify Windows & Android installed PWA restart/offline flows, and add authenticated HTTPS mode to `agent/client.ts` (CLI + MCP using scoped Cloudflare Access service token). | Preserves one canonical hosted source of truth and one shared operation catalog across browser, CLI, and MCP; no second job store and no localhost tunnel. |

## 6. Private Live Migration & Rollback Plan (Post-Proof, Requires Explicit Approval)

Private business setup, approved forms/templates, and selected active jobs stay outside this public repository and are migrated only after Slices 1–4 pass synthetic verification and owner sign-off:

1. **Parallel continuity:** Keep the temporary local live listener running untouched during staging and dry-run reconciliation; never retire or overwrite local `data/` before cutover verification.
2. **Export & dry-run reconciliation:** Take a verified ZIP backup of the local live store (with SHA-256 manifest), run a read-only dry-run migration verifier into the isolated hosted workspace checking job counts, revisions, Draw totals, invoice sequence high-water mark, and every R2 blob SHA-256 (plans, bills, frozen PDFs, logo, approved forms/wording).
3. **Cutover & readback:** Freeze local writes, apply the verified import once (idempotent by job/invoice/document hash), confirm business profile, approved contract/waiver wording, and active job readback from the hosted app with the local PC off.
4. **Rollback:** Because the local backup archive and local listener remain intact and unmodified through cutover, rollback before any new hosted invoice issuance is simply resuming the local copy; after hosted writes begin, rollback uses Workers version rollback (`wrangler rollback`) plus workspace backup export/restore rather than dropping records.
