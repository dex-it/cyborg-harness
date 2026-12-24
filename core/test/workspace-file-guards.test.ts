import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { lockWorkspace, openWorkspace } from '../src/workspace.ts';

// Отказы вокруг файла воркспейса: чужой замок не снимается, каталог на месте файла называется причиной.

async function sandbox() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cyborg-wsg-')));
  return { root, [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) };
}

test('освобождение убирает только свой замок', async () => {
  await using box = await sandbox();
  const file = path.join(box.root, 'w.cyws');
  const lock = `${file}.lock`;
  const own = lockWorkspace(file);
  assert.ok(own.ok);
  // Замок успел перейти другому процессу: прежний владелец его не трогает.
  const foreign = JSON.stringify({ pid: process.pid + 1 });
  await writeFile(lock, foreign);
  own.release();
  assert.equal(await readFile(lock, 'utf8'), foreign);

  await rm(lock);
  const again = lockWorkspace(file);
  assert.ok(again.ok);
  again.release();
  assert.deepEqual(await readdir(box.root), [], 'свой замок снят');
});

test('каталог вместо файла называется причиной', async () => {
  await using box = await sandbox();
  const dir = path.join(box.root, 'team.cyws');
  await mkdir(dir);
  const opened = await openWorkspace({ file: dir, userFile: path.join(box.root, 'user.json'), stateDir: path.join(box.root, 'state') });
  assert.ok(opened.ok);
  try {
    assert.equal(opened.workspace.problems.length, 1);
    assert.ok(opened.workspace.problems[0]?.startsWith(`${dir}: EISDIR`), opened.workspace.problems[0]);
    assert.deepEqual(await readdir(dir), [], 'в каталог ничего не записано');
  } finally {
    opened.workspace.close();
  }
  assert.deepEqual(await readdir(box.root), ['team.cyws'], 'ни замка, ни копии рядом не осталось');
});
