# diligent-projects

Diligent Projects, a web-first construction project workspace.

## Local Estimate demo

This slice uses one synthetic job. It does not use a real job, production storage, or a hosted API. The demo listens only on 127.0.0.1. Local checks and the hosted workflow use Node 24. Vite itself accepts Node ^20.19.0 or >=22.12.0. A plan or supporting file can be up to 8 MB.

```sh
npm ci
npm test
npm run typecheck
npm run build
npm run dev
```

`npm run dev` serves the page at http://127.0.0.1:5197/ and a local revision API at http://127.0.0.1:5199/. The browser keeps the open job in IndexedDB. The API writes only under the gitignored `data/` directory. The sample job is `SYN-JOB-1`. A sample plan is in `checks/fixtures/synthetic-plan.txt`.

`npm run preview` serves the production build on the same page port. That build registers a service worker. The first online visit caches the page and its built assets, and one later reload can open the saved job after both the page server and the local API are stopped. That check is a browser reload, not an installed Android or Windows restart.

Tax, signatures, billing issuance, production storage, and the final estimate grid are outside this slice.
