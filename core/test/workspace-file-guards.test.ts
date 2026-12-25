import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { lockWorkspace, openWorkspace, workspaceHolder } from '../src/workspace.ts';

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
  const options = { file: dir, userFile: path.join(box.root, 'user.json'), stateDir: path.join(box.root, 'state') };
  await assert.rejects(openWorkspace(options), { messageCode: 'workspace.isDirectory', params: { file: dir } });
  assert.deepEqual(await readdir(dir), [], 'в каталог ничего не записано');
  assert.deepEqual(await readdir(box.root), ['team.cyws'], 'ни замка, ни копии рядом не осталось');
});

test('пропавший файл не создаётся открытием; первая запись создаёт его в нынешнем формате', async () => {
  await using box = await sandbox();
  const file = path.join(box.root, 'typo.cyws');
  const options = { file, userFile: path.join(box.root, 'user.json'), stateDir: path.join(box.root, 'state'), migrate: () => assert.fail('переносить нечего') };
  const opened = await openWorkspace(options);
  assert.ok(opened.ok);
  assert.deepEqual(opened.workspace.problems, []);
  opened.workspace.close();
  assert.deepEqual(await readdir(box.root), [], 'открытие оставило файлы');

  const again = await openWorkspace(options);
  assert.ok(again.ok);
  await again.workspace.config.write('workspace', 'list', 1, { items: ['a'] });
  again.workspace.close();
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { cyborg: 2, plugins: {}, settings: { list: { $version: 1, items: ['a'] } } });
  const third = await openWorkspace(options);
  assert.ok(third.ok);
  third.workspace.close();
});

test('занятый воркспейс называет владельца, свободный и брошенный - нет; проверка замка за собой не оставляет', async () => {
  await using box = await sandbox();
  const file = path.join(box.root, 'w.cyws');
  assert.equal(workspaceHolder(file), undefined);
  await writeFile(`${file}.lock`, JSON.stringify({ pid: process.ppid }));
  assert.equal(workspaceHolder(file), process.ppid);
  await writeFile(`${file}.lock`, JSON.stringify({ pid: 2 ** 30 }));
  assert.equal(workspaceHolder(file), undefined);
  assert.deepEqual(await readdir(box.root), []);
});
