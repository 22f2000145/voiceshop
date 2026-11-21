import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildApp } from './app';
import { loadConfig } from './config';
import { createServices } from './services';

// Load apps/server/.env in development (production gets env from the platform's secret store).
const envFile = join(import.meta.dirname, '../.env');
if (process.env.NODE_ENV !== 'production' && existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0 && !(line.slice(0, i) in process.env)) process.env[line.slice(0, i)] = line.slice(i + 1);
  }
}

const cfg = loadConfig();
const svc = createServices(cfg);
const app = await buildApp(svc);
await app.listen({ port: cfg.PORT, host: cfg.HOST });

for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.on(sig, async () => {
    await app.close();
    await svc.pool.end();
    process.exit(0);
  });
