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

The page links a web app manifest (`public/manifest.webmanifest`: identity `/`, start URL and scope `/`, standalone display) and the approved pigeon mark as its icons: 192 and 512 launcher icons, a padded maskable one, and 16, 32 and 48 pixel marks for the tab and the shell (`public/icons`, exported by `checks/app-icons.ts` from the approved avatar, which it checks by digest). The service worker keeps the manifest and icons with the page. To serve the built app and the local API from one loopback origin with its own data folder, build, then start the listener with a port and a named folder:

```sh
npm run build
node --experimental-strip-types server/listen.ts --port 24659 --data stores/synthetic-trial --web dist
```

This is the same listener as `npm run api`, with the same startup recovery, idle recovery and catch-up, on `http://127.0.0.1:24659/`. `--port` and `--data` go together: another origin always names its own data folder, ports 5197 and 5199 and the default `data/` folder are refused, and the same port and folder after a restart open the same records. A port already in use stops the start before any data is touched. One data folder has one listener: a start that names a folder another listener has open, on any port or by any other name for that folder, stops before any recovery or write, and the folder opens again as soon as that listener stops or its process ends. Windows and Linux hold that claim in the system, with no file; macOS and other systems hold it as a lock on an empty `.listener-claim.tmp` inside the folder, which backups leave out. Without arguments the listener is unchanged: port 5199 and `data/`.

### The verified contract working preview (opt-in converter)

By default the listener has no converter: `paper.contract` with a `templateId` returns the working preview with no rendered agreement (`pdfVerification: none`). A launcher operator who owns an isolated converter can turn on the verified working preview by naming it at launch, with the same flags as above:

```sh
node --experimental-strip-types server/listen.ts --port 24659 --data stores/synthetic-trial --web dist --contract-converter http://127.0.0.1:<converter port>
```

- **The only way in.** `--contract-converter` takes exactly `http://127.0.0.1:<port>`: a literal loopback address, an explicit port from 1024 to 65535, no path, query, credentials or other spelling (`localhost`, `0.0.0.0`, IPv6, `https`, a trailing slash), and never the listener's own port or 5197/5199. Anything else stops the launch before the port or the data folder is touched, with the flag named in the message. No request, page, environment variable, discovery step or default supplies a converter, and `HTTP_PROXY`, `NODE_USE_ENV_PROXY` and similar variables are ignored: the listener talks to that address through its own HTTP agent, follows no redirect and sends no credentials.
- **Starting sends nothing.** The listener only checks the flag at start. It makes no health call and sends no document until a person asks for a working preview, so a converter that is down at start, or later, never stops the listener. The ready line then ends with ` contract-converter http://127.0.0.1:<port>`; without the flag it is unchanged.
- **Same qualified protocol.** One `POST /v1/convert-and-extract` with the filled DOCX, a 45 second deadline, no automatic retry, and the local checks of the DOCX, PDF and evidence digests and the completeness verifier. The result is still a working preview: its imported pages keep the working-preview frame, and Keep and signing stay refused for an original template.
- **An outage stays on that path.** A converter that is down (503), busy (503), too slow (504), redirecting (502) or answering with different digests (422) refuses only that preview, once, with no PDF and no write. The manual-PDF preview, Standard documents, Keep of a Standard contract, Jobs and every other operation work as before.
- **Trust boundary.** A loopback port can be opened by any program on this computer. The converter receives the filled agreement, and its answer is checked for consistency (digests and the verifier) but not signed, so a program that took the port first could read that document and return a PDF that passes. The seam is therefore for a single-user owner PC where the operator starts the converter before the listener and nothing else may use the port. Mutual authentication would need a new secret, and is not part of this change. The converter itself should be an isolated service with no network of its own: the tests run the qualified converter in a network-disabled container behind a test-only loopback bridge. How an installed converter is started and reached on `127.0.0.1:<port>` is the operator's install decision; Projects never starts, installs, restarts or discovers one.

### The same preview from a local container, with no port

Instead of a port, a launcher operator can name a converter container they provisioned beforehand on Docker Desktop. The listener reaches it only through Docker Desktop's CLI, so no program has a port to take. In PowerShell:

```powershell
node --experimental-strip-types server/listen.ts --port 24659 --data stores/synthetic-trial --web dist `
  --contract-converter-docker "C:\Program Files\Docker\Docker\resources\bin\docker.exe" `
  --contract-converter-container <64 character container ID> `
  --contract-converter-image sha256:<64 character image ID>
```

- **All three flags, or none.** They go together and never with `--contract-converter`. The CLI is a full local path ending in `\resources\bin\docker.exe` (a per-user Docker Desktop install has its own such path). The container and image are full IDs, never names, short IDs or tags. A wrong spelling or combination stops the launch like any other bad flag. The ready line ends with ` contract-converter container`.
- **The operator provisions.** Projects never creates, starts, stops, pulls or removes a container or image. The image must hold the converter service on port 3000 of its own loopback, with `/usr/bin/python3` and `/usr/bin/timeout`. A container made like this passes the checks, with no other flags or variables:

  ```sh
  docker run -d --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges --memory 1024m --memory-swap 1024m --pids-limit 128 --tmpfs /tmp:rw,nosuid,nodev,size=512m <image ID>
  ```

- **Checked before every conversion.** The named container, from the named Linux image, running; network mode `none` with no other network attached; no published port; no host or shared namespace; no mount of any kind (so no Docker socket) and temporary space only at `/tmp`; read-only root; not privileged, no added capability, device or group, all capabilities dropped, `no-new-privileges` and no other security option, with Docker's masked and read-only system paths in place; a non-root user; and the image's own entrypoint, command, user, variables and working folder. Memory and process limits are not checked.
- **Bounded.** One conversion at a time (a second is answered busy), a filled DOCX of at most 8 MB, an answer of at most 24 MB, a 45 second deadline and no retry. The document goes to the container on standard input, never in a command line; the CLI's error output is discarded and a converter refusal is reduced to its code. Ending `docker exec` does not end what it started, so `timeout` inside the container ends the forwarder at 40 seconds (killed at 42). A conversion the listener has given up on can go on inside until the converter service's own limits end it.
- **An outage stays on that path.** Docker Desktop stopped, the CLI missing, or the container gone, stopped or failing a check refuses only that preview (`contract_converter_unavailable`, HTTP 503, with `details.reason` and for a failed check `details.check`; a hung conversion is `contract_converter_timeout`, 504), with no write and never a fallback to a port. The listener still starts, and the manual-PDF preview, Standard documents and Jobs work as before. A recreated container has a new ID, so the listener is relaunched with it.

**Trust boundary of the container converter.**

- **Trusted:** whoever launches the listener, the CLI file at the given path, the pinned image, and everyone who can control this computer's Docker engine. Docker control is a privileged position: it can read the filled agreement, return a forged PDF that passes the consistency checks, change the container between the check and the run, or give another container the old ID as its name. "Verified" still means consistent, not authentic, and Keep and signing stay refused.
- **What prevents accidental rerouting:** the CLI runs by its full path with no shell and no `PATH` lookup, with an environment of its own (`DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG` and proxy variables are not passed on) and a config folder that holds no saved context, always against the local pipe `npipe:////./pipe/dockerDesktopLinuxEngine`; only full IDs are used.
- **Outside this model:** software that already has Docker control or can rewrite the CLI or image (a per-user install can be rewritten by that user); and a program that creates the engine's pipe name while Docker Desktop is not running, which could pose as the engine, since Projects does not authenticate the pipe's server. Projects changes no Docker permission, group or setting.

Estimate charges round half-up to the nearest cent. That is the current synthetic default, not a final pricing policy.


Signatures, sending documents to customers and production storage are outside this demo. The screens are laid out in one shell: the navigation, one header line per screen, a job's parts as tabs, the sheets on the shared grid (`src/grid`), the helper pane and the status footer (`src/shell`), all styled from `src/design`.

## Agent access: CLI and MCP

Every shipped Estimate operation is in one operation catalog, `server/operations.ts`. The local API's `POST /api/operations/<name>`, the `projects` CLI (`npm run --silent projects -- help`) and the MCP server (`npm run --silent mcp`, so stdout carries only the protocol) all run operations through it, with the same validation, revision checks, idempotent retries and person-or-agent history. Start `npm run api` first. [docs/AGENT_OPERATIONS.md](docs/AGENT_OPERATIONS.md) has usage and the app, HTTP, CLI and MCP parity checklist.
