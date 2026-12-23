import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { HttpResponse } from '@cyborg-harness/contracts';
import { canonicalPath, closedInside, covers } from '../src/canonical-path.ts';
import { OsGateway, type OsEnvironment } from '../src/os-gateway.ts';
import type { PluginManifest } from '../src/manifest.ts';
import { fakePty } from '../../testing/src/fake-pty.ts';

// Шлюз ОС без ядра: сравнение путей в запретах, корни проектов, запуск после выгрузки и общие пределы net.fetch.

const onMac = process.platform === 'darwin';

async function box(env: Partial<OsEnvironment> = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cyborg-gate-')));
  const dirs = { root, data: path.join(root, 'data'), temp: path.join(root, 'temp'), work: path.join(root, 'work'), home: path.join(root, 'home') };
  for (const d of [dirs.work, dirs.home]) await mkdir(d, { recursive: true });
  const gateway = new OsGateway({ dataDir: dirs.data, tempDir: dirs.temp, home: dirs.home, ...env }, () => undefined);
  const plugin = (permissions: PluginManifest['permissions']) => ({ id: 'p', permissions }) as PluginManifest;
  return { ...dirs, gateway, plugin, [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) };
}

// Пары «одно имя на macOS»: регистр, составная и разложенная формы, буквы, чей нижний регистр сам по себе не совпадает.
const SAME = [
  ['notes.md', 'NOTES.MD'],
  ['caf\u00e9', 'cafe\u0301'],
  ['CAF\u00c9', 'cafe\u0301'],
  ['\u0439\u043e\u0434', '\u0418\u0306\u041e\u0414'],
  ['settings', '\u017fettings'],
  ['\u00df', 'ss'],
  ['\u1e9e', '\u00df'],
  ['\u03c3\u03c2', '\u03a3\u03a3'],
  ['hooks', 'hoo\u212as'],
] as const;

test('canonicalPath: равные на macOS записи имени дают один ключ, разные имена - разные', () => {
  for (const [a, b] of SAME) assert.equal(canonicalPath(`/x/${a}/y`), canonicalPath(`/x/${b}/y`), `${a} и ${b}`);
  for (const [a, b] of [['a', 'b'], ['cafe', 'caf\u00e9'], ['ab', 'a.b'], ['a b', 'ab']] as const) assert.notEqual(canonicalPath(`/x/${a}`), canonicalPath(`/x/${b}`), `${a} и ${b}`);
  assert.equal(canonicalPath('/System/Volumes/Data/Users/u'), canonicalPath('/users/U'), 'firmlink тома данных');
  assert.equal(closedInside('/x/Caf\u00e9', '/x/cafe\u0301/inner'), true);
  assert.equal(closedInside('/x/dir', '/x/dir-other'), false);
  assert.equal(closedInside('/System/Volumes/Data', '/Users/u'), true, 'корень тома накрывает и пути без его имени');
});

test('canonicalPath: пары из списка файловая система macOS и правда считает одним файлом', { skip: !onMac }, async () => {
  await using b = await box();
  for (const [i, [a, c]] of SAME.entries()) {
    const dir = path.join(b.work, String(i));
    await mkdir(dir);
    await writeFile(path.join(dir, a), '');
    assert.equal((await stat(path.join(dir, c))).ino, (await stat(path.join(dir, a))).ino, `${a} и ${c}`);
  }
});

test('закрытые зоны и правила: другая запись имени ещё не созданного файла не открывает его', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cyborg-gate-zones-')));
  try {
    await mkdir(path.join(root, 'real'));
    await symlink(path.join(root, 'real'), path.join(root, 'link'));
    await using b = await box({
      protectedPaths: [path.join(root, 'real', 'R\u00e9gistre.json'), path.join(root, 'link', 'later.json')],
      protectedFiles: [{ path: ['.cfg', 'settings.json'], closed: 'all' }],
    });
    const m = b.plugin({ 'fs.read': [root, b.work], 'fs.write': [root, b.work] });
    const denied = async (target: string) => assert.rejects(b.gateway.call(m, 'fs.writeText', [target, 'x']), { code: 'PermissionDenied' }, target);
    await denied(path.join(root, 'real', 're\u0301gistre.JSON'));
    await denied(path.join(root, 'real', 'RE\u0301GISTRE.json.bak'));
    // Настроенный путь идёт через ссылку, а файла ещё нет: закрыт и его настоящий путь.
    await denied(path.join(root, 'real', 'later.json'));
    await mkdir(path.join(b.work, '.cfg'));
    await denied(path.join(b.work, '.cfg', '\u017fettings.json'));
    await assert.rejects(b.gateway.call(m, 'fs.readText', [path.join(b.work, '.cfg', '\u017fettings.json')]), { code: 'PermissionDenied' });
    await mkdir(path.join(b.work, 'repo'));
    await denied(path.join(b.work, 'repo', '.GIT'));
    assert.equal(existsSync(path.join(b.work, 'repo', '.GIT')), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fs.remove: каталог с .git в другом регистре не удаляется', async () => {
  await using b = await box();
  await mkdir(path.join(b.work, 'repo', '.Git'), { recursive: true });
  const m = b.plugin({ 'fs.write': [b.work] });
  await assert.rejects(b.gateway.call(m, 'fs.remove', [path.join(b.work, 'repo')]), { code: 'PermissionDenied', message: /\.git/ });
});

test('covers: каталог накрывает себя и потомков, но не соседа', async () => {
  await using b = await box();
  assert.equal(await covers(b.root, b.home), true);
  assert.equal(await covers(b.home, b.home), true);
  assert.equal(await covers(b.work, b.home), false);
  assert.equal(await covers(b.work, path.join(b.work, 'later', 'file')), true, 'закрытого ещё нет');
});

test('security.setRoots: дом под другим именем каталога (firmlink тома данных) - корень шире проекта', { skip: !onMac }, async () => {
  await using b = await box();
  const m = b.plugin({ 'security.roots': true });
  const volume = '/System/Volumes/Data';
  for (const root of ['/System', '/System/Volumes', volume, path.join(volume, b.root), path.join(volume, b.home)]) {
    await assert.rejects(b.gateway.call(m, 'security.setRoots', [[root]]), { code: 'PermissionDenied', message: /корень шире проекта/ }, root);
  }
  await b.gateway.call(m, 'security.setRoots', [[b.work, path.join(volume, b.work)]]);
});

const MARK = ['-e', 'require("fs").writeFileSync(process.argv[1], "ran")'];

test('выгрузка, пока вызов ждал: process.run, process.spawn, pty.spawn и открытие в системе ничего не запускают', async () => {
  const pty = fakePty();
  const opened: string[] = [];
  await using b = await box({ pty, shell: { openPath: async (p) => void opened.push(p), openExternal: async (u) => void opened.push(u) } });
  const rule = { program: process.execPath, args: ['-e'] };
  const m = b.plugin({ process: [rule], pty: [rule], 'fs.read': [b.work], shell: ['workspace', 'https:', b.work] });
  const mark = path.join(b.work, 'mark');
  await writeFile(path.join(b.work, 'doc.txt'), '');
  const calls: [string, unknown[]][] = [
    ['process.run', [process.execPath, [...MARK, mark], { cwd: b.work }]],
    ['process.spawn', ['one', process.execPath, [...MARK, mark], {}]],
    ['pty.spawn', [{ program: process.execPath, args: [...MARK, mark] }]],
    ['shell.openPath', [path.join(b.work, 'doc.txt')]],
    ['shell.openExternal', ['https://example.com']],
  ];
  for (const [method, args] of calls) {
    const call = b.gateway.call(m, method, args);
    b.gateway.forget(m.id);
    await assert.rejects(call, { code: 'Unavailable', message: /выгружен/ }, method);
  }
  assert.equal(existsSync(mark), false, 'программа не запускалась');
  assert.equal(pty.procs.length, 0);
  assert.deepEqual(opened, []);
  // Без выгрузки те же вызовы проходят.
  await b.gateway.call(m, 'process.run', [process.execPath, [...MARK, mark], {}]);
  assert.equal(existsSync(mark), true);
  await b.gateway.releaseAllPty();
});

test('выгрузка между запуском process.spawn и событием spawn: запущенный процесс гасится', async () => {
  await using b = await box();
  const m = b.plugin({ process: [{ program: process.execPath, args: ['-e'] }] });
  let exited: Promise<NodeJS.Signals | null> | undefined;
  const onChild = (message: unknown) => {
    const { process: child } = message as { process: ChildProcess };
    exited = new Promise((resolve) => child.once('exit', (_code, signal) => resolve(signal)));
    // Сразу после `spawn()`, до события `spawn`: `forget` этот процесс ещё не видит.
    queueMicrotask(() => b.gateway.forget(m.id));
  };
  subscribe('child_process', onChild);
  try {
    await assert.rejects(b.gateway.call(m, 'process.spawn', ['one', process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {}]), { code: 'Unavailable' });
  } finally {
    unsubscribe('child_process', onChild);
  }
  assert.ok(exited, 'процесс запускался');
  assert.ok(['SIGTERM', 'SIGKILL'].includes((await exited) ?? ''));
});

/** Ответы, тело которых тест выдаёт по частям. */
function served() {
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const serve = (async () => new Response(new ReadableStream<Uint8Array>({ start: (c) => void bodies.push(c) }))) as typeof fetch;
  return { bodies, serve };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('net.fetch: предел одновременных запросов плагина; место освобождается ответом и выгрузкой', async () => {
  const { bodies, serve } = served();
  await using b = await box({ fetch: serve, limits: { fetches: 2 } });
  const m = b.plugin({ net: ['api.example'] });
  const get = () => b.gateway.call(m, 'net.fetch', ['https://api.example/', {}]) as Promise<HttpResponse>;
  const first = get();
  const second = get();
  await assert.rejects(get(), { code: 'Invalid', message: /уже 2 запросов/ });
  await settle();
  bodies[0]?.close();
  await first;
  const third = get();
  await settle();
  bodies[1]?.close();
  bodies[2]?.close();
  await Promise.all([second, third]);
  // Выгрузка: новое поколение плагина считает запросы с нуля, хотя прежние ещё не закрыты.
  const old = [get(), get()];
  b.gateway.forget(m.id);
  const next = [get(), get()];
  await settle();
  for (const c of bodies.slice(3)) c.close();
  await Promise.all([...old, ...next]);
});

test('net.fetch: общий предел памяти ответов плагина; после ответа память освобождается', async () => {
  const { bodies, serve } = served();
  await using b = await box({ fetch: serve, limits: { fetchBytes: 10 } });
  const m = b.plugin({ net: ['api.example'] });
  const get = () => b.gateway.call(m, 'net.fetch', ['https://api.example/', {}]) as Promise<HttpResponse>;
  const first = get();
  const second = get();
  await settle();
  bodies[0]?.enqueue(Buffer.from('123456'));
  await settle();
  bodies[1]?.enqueue(Buffer.from('123456'));
  await assert.rejects(second, { code: 'Invalid', message: /больше 10 байт памяти разом/ });
  bodies[0]?.close();
  assert.equal((await first).body, '123456');
  const third = get();
  await settle();
  bodies[2]?.enqueue(Buffer.from('1234567890'));
  bodies[2]?.close();
  assert.equal((await third).body, '1234567890');
});
