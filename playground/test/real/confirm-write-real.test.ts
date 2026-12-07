// Окно вопроса о записи (FR-CH-3031) на НАСТОЯЩЕМ Electron: страница без скриптов, ответ приходит переходом по ссылке. Нужны окно и дисплей (Linux - xvfb-run).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { build } from 'esbuild';

test('ST-3001/19: настоящее окно вопроса: фокус на отмене, «Записать» - только после паузы, закрытие и нет окна - не «да»', async () => {
  // Нужен собранный адаптер (`npm run build`): проверяется тот же `electronOs`, что берёт приложение.
  const dir = await mkdtemp(path.join(tmpdir(), 'cyborg-confirm-real-'));
  try {
    const entry = path.join(dir, 'main.cjs');
    await build({ entryPoints: [path.join(import.meta.dirname, 'confirm-write-main.mjs')], outfile: entry, bundle: true, platform: 'node', format: 'cjs', external: ['electron', 'node-pty'], logLevel: 'warning', logOverride: { 'empty-import-meta': 'silent' } });
    const electron = createRequire(import.meta.url)('electron') as string;
    const args = [entry, `--user-data-dir=${path.join(dir, 'data')}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])];
    const { stdout } = await promisify(execFile)(electron, args, { timeout: 90_000 });
    const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
    assert.ok(line, stdout);
    assert.deepEqual(JSON.parse(line.slice('RESULT '.length)), { noWindow: 'rejected', enterOnFocus: 'false', tabEnter: 'true', tooEarlyBeforeEscape: 'waiting', tooEarly: 'false', closed: 'false' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
