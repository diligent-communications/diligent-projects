# diligent-projects

Diligent Projects, a web-first construction project workspace.

## Local Estimate demo

This slice uses one synthetic job. It does not use a real job, production storage, or a hosted API.

```sh
npm ci
npm test
npm run typecheck
npm run build
npm run dev
```

`npm run dev` serves the page at http://127.0.0.1:5197/ and a local revision API at http://127.0.0.1:5199/. The browser keeps the open job in IndexedDB. The API writes only under the gitignored `data/` directory. The sample job is `SYN-JOB-1`. A sample plan is in `checks/fixtures/synthetic-plan.txt`.

`npm run preview` serves the production build on the same page port. That build registers a service worker so a previously opened job can reload after both the page server and the local API are stopped. The local check for that path was a desktop browser reload. It does not show an installed Android or Windows restart.

Tax, signatures, billing issuance, production storage, and the final estimate grid are outside this slice.
