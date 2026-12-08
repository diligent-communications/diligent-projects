/**
 * Generate a PBKDF2-SHA256 hash compatible with Cloudflare Workers (`OWNER_PASSWORD_HASH`).
 * Reads the passphrase from stdin so it never appears in shell history or process argv.
 *
 * Usage:
 *   echo "synthetic-passphrase" | node --experimental-strip-types cloudflare/hash-password.ts
 */
import { hashPassword } from './auth.ts';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

const passphrase = await readStdin();
if (passphrase.length < 8) {
  process.stderr.write('Passphrase must be at least 8 characters (read from stdin).\n');
  process.exit(1);
}
const hashed = await hashPassword(passphrase);
process.stdout.write(`${hashed}\n`);
