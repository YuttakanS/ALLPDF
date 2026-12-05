/* global process, console */
// Phase 1H / H1a.1: Playwright web server for the metrics build (port 4174).
//
// Builds `dist-metrics` and serves it. A lock file stops a second, overlapping
// e2e/perf run from rebuilding `dist-metrics` while the first run still serves it
// (that made the first run fail with "not a metrics build"). The lock holds the
// owner's process id; a lock whose process is gone (for example after Playwright
// killed the server) is taken over.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';

const LOCK = 'dist-metrics.lock';

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function takeLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(LOCK, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const owner = Number.parseInt(readFileSync(LOCK, 'utf8'), 10);
      if (Number.isFinite(owner) && owner !== process.pid && isAlive(owner)) {
        console.error(
          `[serve-metrics] Another test run (process ${owner}) is using dist-metrics. ` +
            'Run one `pnpm test:e2e` / `pnpm test:perf` at a time.'
        );
        process.exit(1);
      }
      rmSync(LOCK, { force: true });
    }
  }
  throw new Error('[serve-metrics] could not take the dist-metrics lock');
}

function releaseLock() {
  try {
    if (Number.parseInt(readFileSync(LOCK, 'utf8'), 10) === process.pid)
      rmSync(LOCK, { force: true });
  } catch {
    // already gone
  }
}

takeLock();
process.on('exit', releaseLock);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => process.exit(0));
}

const build = spawnSync('pnpm build:metrics', { stdio: 'inherit', shell: true });
if (build.status !== 0) process.exit(build.status ?? 1);

const server = spawn(
  'pnpm exec vite preview --outDir dist-metrics --port 4174 --strictPort --host 127.0.0.1',
  {
    stdio: 'inherit',
    shell: true,
  }
);
server.on('exit', (code) => process.exit(code ?? 0));
