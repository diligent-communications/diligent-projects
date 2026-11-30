import { spawn } from 'node:child_process';

const api = spawn(process.execPath, ['--experimental-strip-types', 'server/listen.ts'], {
  stdio: 'inherit',
  cwd: process.cwd(),
});
const client = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', '5197', '--strictPort'], {
  stdio: 'inherit',
  cwd: process.cwd(),
});

function stop() {
  if (!api.killed) api.kill();
  if (!client.killed) client.kill();
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
api.on('exit', (code) => {
  if (code && code !== 0) process.stdout.write(`local api exited ${code}\n`);
});
client.on('exit', (code) => {
  stop();
  process.exit(code ?? 0);
});
