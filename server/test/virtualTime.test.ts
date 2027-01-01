/**
 * v1.229.3 — the clock of the whole-house tests (helpers/virtualTime.ts) stands while a file is opened, written, read and closed. It runs on as
 * soon as nothing of the kind is under way, so what it does not see lasts as long on the set clock as the disk takes.
 * In a process of its own: importing it replaces the timers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

test('★★★ the set clock sees a file being opened, written, read and closed, and that nothing is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'virtual-time-'));
  try {
    const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      const { filesBusy, drain } = await import(${JSON.stringify(pathToFileURL(resolve(HERE, 'helpers/virtualTime.ts')).href)});
      const { open } = await import('node:fs/promises');
      const seen = {};
      // Each by itself: a request is still listed in the turn of the loop in which it ends, and would stand in for the next.
      const during = async (what, start) => {
        await drain();
        const before = filesBusy();
        const started = start();
        seen[what] = [before, filesBusy()];
        return await started;
      };
      const file = await during('open', () => open(${JSON.stringify(join(dir, 'a'))}, 'w+'));
      await during('write', () => file.write('words'));
      await during('read', () => file.read(Buffer.alloc(5), 0, 5, 0));
      await during('close', () => file.close());
      await during('nothing', () => null);
      process.stdout.write(JSON.stringify(seen));
    `], { cwd: resolve(HERE, '..'), encoding: 'utf8' });
    const seen = [false, true];
    assert.deepEqual(JSON.parse(out), { open: seen, write: seen, read: seen, close: seen, nothing: [false, false] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
