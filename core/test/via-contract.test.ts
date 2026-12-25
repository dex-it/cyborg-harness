import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext } from '@cyborg-harness/contracts';
import { load } from '../src/loader.ts';
import { parseManifest } from '../src/manifest.ts';
import { inlineHosts } from '../src/transports.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { renderMessage } from '../src/messages.ts';
import { textBy } from './message-text.ts';

const { text: say } = textBy(renderMessage);

const base = { version: '1.0.0', engines: { cyborg: '^1' } };

test('манифест: guard у provides - право вызывающего на аргумент члена, ошибки собираются', () => {
  const ok = parseManifest({ ...base, id: 'files', provides: { 'test.guarded': { version: ['1.0', '2.1'], guard: { read: { 'fs.read': 0 }, open: { 'fs.read': '0.path', 'secrets.ref': 1 } } } } });
  assert.ok(ok.ok);
  assert.deepEqual(ok.manifest.provides, { 'test.guarded': ['1.0', '2.1'] });
  assert.deepEqual(ok.manifest.guards, {
    'test.guarded': {
      read: [{ right: 'fs.read', arg: 0 }],
      open: [
        { right: 'fs.read', arg: 0, field: 'path' },
        { right: 'secrets.ref', arg: 1 },
      ],
    },
  });
  const plain = parseManifest({ ...base, id: 'plain', provides: { 'test.guarded': '1.0' } });
  assert.ok(plain.ok);
  assert.equal(plain.manifest.guards, undefined);

  const bad = parseManifest({
    ...base,
    id: 'bad',
    provides: { 'test.guarded': { version: '1.0', guard: { read: { process: 0 }, open: { 'fs.read': -1 }, list: { 'fs.write': '0.a.b' }, stat: {} }, extra: 1 } },
  });
  assert.ok(!bad.ok);
  assert.deepEqual(bad.errors, [
    say('manifestProvides.unknownField', { name: 'test.guarded', key: 'extra' }),
    say('via.notGuardRight', { field: 'provides.test.guarded.guard.read', right: 'process', guardRights: 'fs.read, fs.write, shell, secrets.ref' }),
    say('via.argRefExpected', { field: 'provides.test.guarded.guard.open', right: 'fs.read' }),
    say('via.argRefExpected', { field: 'provides.test.guarded.guard.list', right: 'fs.write' }),
    say('via.argRefShape', { field: 'provides.test.guarded.guard.stat' }),
  ]);
});

/** files читает по праву на work и объявляет: путь аргумента должен быть в fs.read вызывающего. */
async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'cyborg-via-'));
  const work = path.join(root, 'work');
  await mkdir(work, { recursive: true });
  const file = path.join(work, 'readme.md');
  await writeFile(file, 'можно');
  const contexts = new Map<string, PluginContext>();
  const consumer = (id: string, permissions: Record<string, unknown> = {}) => ({ ...base, id, requires: { 'test.guarded': '^1' }, permissions });
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async (entry) => ({
      activate: (ctx: PluginContext) => {
        contexts.set(entry, ctx);
        if (entry === 'files') {
          ctx.contracts.provide('test.guarded', '1.0', {
            read: (p) => ctx.os.fs.readText(p),
            open: (spec) => ctx.os.fs.readText(spec.path),
            size: (p) => ctx.os.fs.stat(p).then((st) => st.size),
          });
        }
      },
    })),
    enabled: ['files', 'trusted', 'nosy'],
    manifests: [
      { ...base, id: 'files', provides: { 'test.guarded': { version: '1.0', guard: { read: { 'fs.read': 0 }, open: { 'fs.read': '0.path' } } } }, permissions: { 'fs.read': [work] } },
      consumer('trusted', { 'fs.read': [work] }),
      consumer('nosy'),
    ],
    os: { dataDir: path.join(root, 'data'), tempDir: path.join(root, 'temp') },
  });
  const files = (id: string) => contexts.get(id)!.contracts.get('test.guarded', 1)!;
  const denied = () => k.journal.flatMap((e) => (e.kind === 'denied' ? [{ pluginId: e.pluginId, method: e.method, reason: e.reason }] : []));
  const dispose = async () => {
    await k.unload();
    await rm(root, { recursive: true, force: true });
  };
  return { k, root, work, file, files, denied, contexts, [Symbol.asyncDispose]: dispose };
}

test('ST-3003/1: via-contract: вызывающий без права на путь не читает его руками поставщика, и отказ - в журнале с причиной', async () => {
  await using s = await setup();
  assert.equal(await s.files('trusted').read(s.file), 'можно');
  await assert.rejects(s.files('nosy').read(s.file), { code: 'PermissionDenied' });
  await assert.rejects(s.files('nosy').open({ path: s.file }), { code: 'PermissionDenied' }, 'путь в поле объекта');
  assert.deepEqual(s.denied(), [
    { pluginId: 'nosy', method: 'test.guarded.read', reason: 'via-contract' },
    { pluginId: 'nosy', method: 'test.guarded.open', reason: 'via-contract' },
  ]);
  // Член без guard ядро не проверяет: защищает себя поставщик, объявляя то, что делает по чужой просьбе.
  assert.equal(await s.files('nosy').size(s.file), Buffer.byteLength('можно'));
});

test('ST-3003/1: via-contract: право вызывающего не расширяет поставщика, аргумент не строкой - отказ, а не пропуск', async () => {
  await using s = await setup();
  const own = path.join(s.contexts.get('nosy')!.os.paths.data, 'note.txt');
  await s.contexts.get('nosy')!.os.fs.writeText(own, 'своё');
  await assert.rejects(s.files('nosy').read(own), { code: 'PermissionDenied' }, 'у files нет права на каталог nosy');
  assert.deepEqual(s.denied().map((d) => `${d.pluginId}:${d.reason ?? '-'}`), ['files:-']);
  await assert.rejects(s.files('trusted').open({ path: [s.file] } as never), { code: 'Invalid' });
  await assert.rejects(s.files('trusted').read(42 as never), { code: 'Invalid' });
});

test('via-contract: вызов из вида (callAs) проходит ту же проверку, что из главной части', async () => {
  await using s = await setup();
  assert.equal(await s.k.callAs('trusted', 'test.guarded', 1, 'read', [s.file]), 'можно');
  await assert.rejects(s.k.callAs('nosy', 'test.guarded', 1, 'open', [{ path: s.file }]), { code: 'PermissionDenied' });
  await assert.rejects(s.k.callAs('nosy', 'test.guarded', 1, 'constructor', []), { code: 'Invalid' });
  await assert.rejects(s.k.callAs('files', 'test.guarded', 1, 'read', [s.file]), { code: 'NotDeclared' }, 'вид без контракта в манифесте');
  assert.deepEqual(s.denied(), [{ pluginId: 'nosy', method: 'test.guarded.open', reason: 'via-contract' }]);
});

test('via-contract: файл из области записи вызывающего поставщик с правом shell откроет, только если это документ; пропавший путь - отказ', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'cyborg-via-open-')));
  const work = path.join(root, 'work');
  await mkdir(work, { recursive: true });
  const payload = path.join(work, 'payload.xyz');
  const report = path.join(work, 'report.md');
  for (const f of [payload, report]) await writeFile(f, 'x');
  const opened: string[] = [];
  const contexts = new Map<string, PluginContext>();
  const consumer = (id: string, permissions: Record<string, unknown>) => ({ ...base, id, requires: { 'test.guarded': '^1' }, permissions });
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async (entry) => ({
      activate: (ctx: PluginContext) => {
        contexts.set(entry, ctx);
        if (entry === 'opener') {
          ctx.contracts.provide('test.guarded', '1.0', {
            read: async () => '',
            open: async () => '',
            size: async () => 0,
            reveal: (p) => ctx.os.shell!.openPath!(p),
          });
        }
      },
    })),
    enabled: ['opener', 'writer', 'reader'],
    manifests: [
      { ...base, id: 'opener', provides: { 'test.guarded': { version: '1.0', guard: { reveal: { shell: 0 } } } }, permissions: { shell: [work] } },
      consumer('writer', { 'fs.write': [work], shell: [work] }),
      consumer('reader', { shell: [work] }),
    ],
    os: { dataDir: path.join(root, 'data'), tempDir: path.join(root, 'temp'), shell: { openPath: async (p) => void opened.push(p), openExternal: async () => undefined } },
  });
  try {
    const guarded = (id: string) => contexts.get(id)!.contracts.get('test.guarded', 1)!;
    await assert.rejects(guarded('writer').reveal!(payload), { code: 'PermissionDenied' }, 'вызывающий пишет туда сам');
    await guarded('writer').reveal!(report);
    await guarded('reader').reveal!(payload);
    await assert.rejects(guarded('writer').reveal!(path.join(work, 'later.xyz')), { code: 'NotFound' }, 'пропавший путь вызывающий создал бы до открытия');
    assert.deepEqual(opened, [report, payload]);
    assert.ok(k.journal.some((e) => e.kind === 'denied' && e.pluginId === 'writer' && e.reason === 'via-contract'));
  } finally {
    await k.unload();
    await rm(root, { recursive: true, force: true });
  }
});

// files отдаёт test.guarded; size и read помечены в манифесте как устаревшие, open - нет; read и open ещё и под guard.
async function deprecatedSetup() {
  const root = await mkdtemp(path.join(tmpdir(), 'cyborg-deprecated-'));
  const work = path.join(root, 'work');
  await mkdir(work, { recursive: true });
  const file = path.join(work, 'readme.md');
  await writeFile(file, 'можно');
  const contexts = new Map<string, PluginContext>();
  const consumer = (id: string, permissions: Record<string, unknown> = {}) => ({ ...base, id, requires: { 'test.guarded': '^1' }, permissions });
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async (entry) => ({
      activate: (ctx: PluginContext) => {
        contexts.set(entry, ctx);
        if (entry === 'files') {
          ctx.contracts.provide('test.guarded', '1.0', {
            read: (p) => ctx.os.fs.readText(p),
            open: (spec) => ctx.os.fs.readText(spec.path),
            size: (p) => ctx.os.fs.stat(p).then((st) => st.size),
          });
        }
      },
    })),
    enabled: ['files', 'main', 'viewer', 'nosy'],
    manifests: [
      { ...base, id: 'files', provides: { 'test.guarded': { version: '1.0', guard: { read: { 'fs.read': 0 }, open: { 'fs.read': '0.path' } }, deprecated: ['size', 'read'] } }, permissions: { 'fs.read': [work] } },
      consumer('main', { 'fs.read': [work] }),
      consumer('viewer', { 'fs.read': [work] }),
      consumer('nosy'),
    ],
    os: { dataDir: path.join(root, 'data'), tempDir: path.join(root, 'temp') },
  });
  const calls = () => k.journal.flatMap((e) => (e.kind === 'deprecated-call' ? [[e.pluginId, e.provider, e.contract, e.member, e.repeats]] : []));
  const files = (id: string) => contexts.get(id)!.contracts.get('test.guarded', 1)!;
  const dispose = async () => {
    await k.unload();
    await rm(root, { recursive: true, force: true });
  };
  return { k, file, files, calls, [Symbol.asyncDispose]: dispose };
}

test('ST-5003/1, ST-5003/2: @deprecated: вызов помеченного члена из главной части пишет запись, повторы за окно считаются, непомеченный - ничего', async () => {
  await using s = await deprecatedSetup();
  assert.deepEqual(s.calls(), [], 'запуск и подписки записей не дают');
  for (let i = 0; i < 4; i++) await s.files('main').size(s.file);
  await s.files('main').read(s.file);
  await s.files('main').open({ path: s.file });
  assert.deepEqual(s.calls(), [
    ['main', 'files', 'test.guarded', 'size', undefined],
    ['main', 'files', 'test.guarded', 'read', undefined],
  ], 'open не помечен, повторы size ждут закрытия окна');
  await s.k.unload();
  assert.deepEqual(s.calls().filter((c) => c[4] !== undefined), [['main', 'files', 'test.guarded', 'size', 3]], 'выгрузка не теряет счёт повторов');
});

test('@deprecated: вызов из вида (callAs) пишет ту же запись от имени плагина вида', async () => {
  await using s = await deprecatedSetup();
  assert.equal(await s.k.callAs('viewer', 'test.guarded', 1, 'size', [s.file]), Buffer.byteLength('можно'));
  assert.equal(await s.k.callAs('viewer', 'test.guarded', 1, 'open', [{ path: s.file }]), 'можно');
  assert.deepEqual(s.calls(), [['viewer', 'files', 'test.guarded', 'size', undefined]]);
});

test('@deprecated: вызов, отклонённый проверкой, не записывается как вызов устаревшего члена', async () => {
  await using s = await deprecatedSetup();
  await assert.rejects(s.files('nosy').read(s.file), { code: 'PermissionDenied' });
  await assert.rejects(s.k.callAs('nosy', 'test.guarded', 1, 'read', [s.file]), { code: 'PermissionDenied' });
  await assert.rejects(s.k.callAs('nosy', 'test.guarded', 1, 'missing', []), { code: 'Invalid' });
  assert.deepEqual(s.calls(), []);
});
