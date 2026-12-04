# diligent-projects

Diligent Projects, a web-first construction project workspace.

## Local Estimate demo

This slice uses one synthetic job. It does not use a real job, production storage, or a hosted API. The demo listens only on 127.0.0.1. Use Node 24. `npm test`, `npm run dev`, and `npm run api` run TypeScript with Node's type stripping, which Node 20 cannot do. Vite itself accepts Node ^20.19.0 or >=22.12.0, and that range is not enough for those scripts. The hosted workflow uses Node 24. A plan or supporting file can be up to 8 MB. An empty (0-byte) file is refused when it is attached.

```sh
npm ci
npm test
npm run typecheck
npm run build
npm run dev
npm run api
npm run preview
```

`npm run dev` serves the page at http://127.0.0.1:5197/ and starts the local revision API at http://127.0.0.1:5199/. `npm run api` starts only that API. The browser keeps the open job in IndexedDB. The API writes only under the gitignored `data/` directory. The sample job is `SYN-JOB-1`. A sample plan is in `checks/fixtures/synthetic-plan.txt`. This local demo does not background-poll `GET /api/jobs/:id`. Another browser learns about a newer server revision when the job page loads or reloads, when its tab regains focus or becomes visible, when it edits, or when it hits a conflict. Opening the job from the Jobs list does not read the API itself; the page load and the focus check above do.

`npm run preview` serves the production build on the same page port. It does not start the API. Run `npm run api` in a second terminal when that page needs the local API. The production build registers a service worker. The first online visit caches the page and its built assets, and one later reload can open the saved job after both the page server and the local API are stopped. That check is a browser reload, not an installed Android or Windows restart.

### The installable web app on one origin

The page links a web app manifest (`public/manifest.webmanifest`: identity `/`, start URL and scope `/`, standalone display) and the shell's home mark as its icons (`public/icons`, drawn by `checks/app-icons.ts`). The service worker keeps the manifest and icons with the page. To serve the built app and the local API from one loopback origin with its own data folder, build, then start the listener with a port and a named folder:

```sh
npm run build
node --experimental-strip-types server/listen.ts --port 24659 --data stores/synthetic-trial --web dist
```

This is the same listener as `npm run api`, with the same startup recovery, idle recovery and catch-up, on `http://127.0.0.1:24659/`. `--port` and `--data` go together: another origin always names its own data folder, ports 5197 and 5199 and the default `data/` folder are refused, and the same port and folder after a restart open the same records. A port already in use stops the start before any data is touched. One data folder has one listener: a start that names a folder another listener has open, on any port or by any other name for that folder, stops before any recovery or write, and the folder opens again as soon as that listener stops or its process ends. Windows and Linux hold that claim in the system, with no file; macOS and other systems hold it as a lock on an empty `.listener-claim.tmp` inside the folder, which backups leave out. Without arguments the listener is unchanged: port 5199 and `data/`.

Estimate charges round half-up to the nearest cent. That is the current synthetic default, not a final pricing policy.

Signatures, sending documents to customers and production storage are outside this demo. The screens are laid out in one shell: the navigation, one header line per screen, a job's parts as tabs, the sheets on the shared grid (`src/grid`), the helper pane and the status footer (`src/shell`), all styled from `src/design`.

## Agent access: CLI and MCP

Every shipped Estimate operation is in one operation catalog, `server/operations.ts`. The local API's `POST /api/operations/<name>`, the `projects` CLI (`npm run --silent projects -- help`) and the MCP server (`npm run --silent mcp`, so stdout carries only the protocol) all run operations through it, with the same validation, revision checks, idempotent retries and person-or-agent history. Start `npm run api` first. [docs/AGENT_OPERATIONS.md](docs/AGENT_OPERATIONS.md) has usage and the app, HTTP, CLI and MCP parity checklist.
