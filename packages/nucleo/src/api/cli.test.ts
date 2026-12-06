// #747: exercise the real CLI with a signal queued while its ready log is being written.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { instancesDir, readLock } from '../owner/index.ts';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const HOOKS_ONLY = ['--no-history', '--no-desktop', '--no-github', '--no-telemetry'];
const CORE_VARS = ['AHRENA_CONSOLE_PORT', 'AHRENA_CONSOLE_CORE_PORT', 'AHRENA_CONSOLE_DB', 'AHRENA_CONSOLE_DATA_DIR', 'AHRENA_CONSOLE_HOME', 'XDG_DATA_HOME', 'APPDATA'];

/** #747: Queue the OS signal synchronously, without letting JS dispatch it until startup returns to the loop. */
function signalAtReady(signal: NodeJS.Signals): string {
  const source = `
    const write = process.stderr.write.bind(process.stderr);
    let sent = false;
    process.stderr.write = (...args) => {
      const result = write(...args);
      if (!sent && String(args[0]).includes('listening on port ')) {
        sent = true;
        process.kill(process.pid, ${JSON.stringify(signal)});
      }
      return result;
    };
  `;
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

for (const option of ['--no-lock', 'registered']) {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    test(`#747/AC-2: ${option} core handles ${signal} queued at readiness`, { timeout: 20_000 }, async (t) => {
      const home = mkdtempSync(join(tmpdir(), 'ahrena-ready-signal-'));
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
      for (const name of CORE_VARS) delete env[name];
      const args = option === 'registered' ? [] : [option];
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', signalAtReady(signal), CLI, ...args, ...HOOKS_ONLY], { env, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => (stderr += chunk));
      const closed = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await closed;
        rmSync(home, { recursive: true, force: true });
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${option} ${signal}: child did not close within 10000 ms (exitCode=${child.exitCode}, signalCode=${child.signalCode}); stderr: ${stderr.slice(-2_000)}`)), 10_000);
      });
      try {
        assert.equal(await Promise.race([closed, deadline]), 0, stderr);
      } finally {
        clearTimeout(timer);
      }
      assert.match(stderr, /listening on port [1-9]\d*/);
      const consoleDir = join(home, '.ahrena-console');
      const registry = instancesDir(consoleDir);
      assert.deepEqual(existsSync(registry) ? readdirSync(registry) : [], [], 'shutdown removes the registry entry');
      assert.equal(readLock(consoleDir), null, 'shutdown releases its lock');
    });
  }
}
