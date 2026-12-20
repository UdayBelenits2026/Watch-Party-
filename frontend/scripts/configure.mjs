import { writeFileSync } from 'node:fs';

const origin = new URL(
  process.env.WATCH_PARTY_BACKEND_URL ||
    (process.env.VERCEL ? '' : 'http://localhost:8000'),
);
const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
if (
  (origin.protocol !== 'https:' && !(loopback && origin.protocol === 'http:')) ||
  origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password ||
  (process.env.VERCEL && loopback)
) {
  throw new Error('WATCH_PARTY_BACKEND_URL must be an HTTPS origin on Vercel.');
}

writeFileSync(
  new URL('../src/app/core/backend.generated.ts', import.meta.url),
  `export const BACKEND_URL = ${JSON.stringify(origin.origin)};\n`,
);
