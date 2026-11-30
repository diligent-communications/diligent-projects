import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createJobStore } from './job-store.ts';
import { handleApi } from './local-api.ts';

const store = createJobStore(resolve(process.cwd(), 'data'));
const server = createServer((request, response) => {
  handleApi(store, request, response).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'local_api_failed';
    response.writeHead(message === 'body_too_large' ? 413 : 500, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: message }));
  });
});

server.listen(5199, '127.0.0.1', () => {
  process.stdout.write(`local api pid ${process.pid} http://127.0.0.1:5199\n`);
});
