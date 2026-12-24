import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openTarget } from '../src/open-target.ts';
import { textOf } from './message-like.ts';

const posix = process.platform !== 'win32';

test('ST-3002/10: открытие с окружением идёт системной программой, без него и без программы - средствами приложения', { skip: !posix }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cyborg-open-'));
  try {
    const opener = path.join(dir, 'open');
    await writeFile(opener, `#!/bin/sh\n[ "$CHOSEN" = yes ] && [ "$1" = https://example.org/ ] || exit 3\n`);
    await chmod(opener, 0o755);
    const fallback: string[] = [];
    const use = (target: string) => Promise.resolve(void fallback.push(target)).then(() => '');
    assert.equal(await openTarget('https://example.org/', { CHOSEN: 'yes' }, use, { opener }), '');
    assert.equal(await openTarget('https://example.org/', { CHOSEN: 'no' }, use, { opener }), textOf('electron.open.exitCode', { opener, code: 3 }));
    assert.deepEqual(fallback, []);
    await openTarget('a', undefined, use, { opener });
    await openTarget('b', {}, use, { opener: path.join(dir, 'нет такой') });
    assert.deepEqual(fallback, ['a', 'b']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
