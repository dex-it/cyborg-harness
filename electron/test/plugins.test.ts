import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inlineHosts } from '@cyborg-harness/core';
import type { Kernel, PluginModule, TraceRecord } from '@cyborg-harness/core';
import type { PluginContext } from '@cyborg-harness/contracts';
import { MENU_OWNER, WINDOW_OWNER } from '@cyborg-harness/core';
import { DELIVERY_FILE, writeDelivery } from '@cyborg-harness/core/delivery';
import { ENTRY_FILES as CHECKED_ENTRY_FILES } from '@cyborg-harness/core/plugin-check';
import type { KeyRow } from '../src/snapshot.ts';
import { resolveViewRequest, viewCsp, viewHeaders } from '../src/view-files.ts';
import { discoverPlugins, ENTRY_FILES, PluginsService, readSchemaFile, startPlugins } from '../src/plugins.ts';
import { like, textOf } from './message-like.ts';
import { waitFor } from './wait-for.ts';

// Контракт для плагинов-подделок теста: карту контрактов приложения (playground/plugins/contracts.ts) пакет не знает.
declare module '@cyborg-harness/contracts' {
  interface Contracts {
    'demo.echo': { 1: { say(text: string): Promise<string> } };
  }
}

/** Причина пустого каталога: ищутся все имена точки входа, а плагин не запустится. */
const WONT_START = { code: 'electron.discover.pluginWillNotStart', params: { id: 'empty' } };
const ENTRY_NAMES = 'index.mjs, index.js, index.ts';
/** Причина поставки без index.mjs при найденном index.ts. */
const OTHER_ENTRY = { code: 'electron.discover.otherEntry', params: { other: 'index.ts', entry: 'index.mjs' } };

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-plugins-'));
}

function plugin(dir: string, id: string, manifest: Record<string, unknown>, code?: string, file = 'index.mjs'): void {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.writeFileSync(path.join(dir, id, 'manifest.json'), JSON.stringify({ id, version: '1.0.0', engines: { cyborg: '^1' }, ...manifest }));
  if (code) fs.writeFileSync(path.join(dir, id, file), code);
}

test('ST-1001/4, ST-1001/5, ST-6001/3: поиск: встроенные раньше пользовательских, повтор id - второму не достаётся точка входа, битый JSON - в problems', () => {
  const builtin = tmp();
  const user = tmp();
  plugin(builtin, 'files', {}, 'export default {}');
  plugin(user, 'files', {}, 'export default {}', 'index.ts');
  plugin(user, 'notes', {}, 'export default {}', 'index.ts');
  fs.mkdirSync(path.join(user, 'broken'));
  fs.writeFileSync(path.join(user, 'broken', 'manifest.json'), '{ нет');
  const found = discoverPlugins([builtin, user, path.join(user, 'нет-каталога')]);
  assert.equal(found.manifests.length, 2, 'манифест второго files не передаётся ядру: иначе граф откажет обоим');
  assert.match(found.entries.get('files') ?? '', new RegExp(`${path.basename(builtin)}/files/index\\.mjs$`));
  assert.match(found.entries.get('notes') ?? '', /notes\/index\.ts$/);
  assert.equal(found.problems.length, 2);
  assert.ok(found.problems.some((p) => p.includes('broken')));
  assert.ok(found.problems.some((p) => p.includes(textOf('electron.discover.duplicateId', { id: 'files', home: path.join(user, 'files'), first: path.join(builtin, 'files') }))));
  assert.deepEqual([...found.origins], [['files', builtin], ['notes', user]]);
});

test('поиск: набор имён точки входа тот же, что у проверки плагина (check и сборка): иначе check одобрит плагин, который стенд не найдёт', () => {
  assert.deepEqual(ENTRY_FILES, CHECKED_ENTRY_FILES);
});

test('поиск: порядок index.mjs, index.js, index.ts; каталог с таким именем точкой входа не считается', () => {
  const dir = tmp();
  plugin(dir, 'first', {}, 'export default {}', 'index.js');
  fs.writeFileSync(path.join(dir, 'first', 'index.ts'), 'export default {}');
  fs.mkdirSync(path.join(dir, 'first', 'index.mjs'));
  plugin(dir, 'second', {}, 'export default {}', 'index.ts');
  const found = discoverPlugins([dir]);
  assert.match(found.entries.get('first') ?? '', /first\/index\.js$/, 'каталог index.mjs пропущен, index.js раньше index.ts');
  assert.match(found.entries.get('second') ?? '', /second\/index\.ts$/);
});

test('поиск: несколько точек входа в каталоге - загружается первая, и в problems сказано, какая и из каких', () => {
  const dir = tmp();
  plugin(dir, 'both', {}, 'export default {}', 'index.js');
  fs.writeFileSync(path.join(dir, 'both', 'index.ts'), 'export default {}');
  plugin(dir, 'single', {}, 'export default {}', 'index.js');
  const found = discoverPlugins([dir]);
  assert.deepEqual(found.problems, [textOf('electron.discover.severalEntries', { home: path.join(dir, 'both'), present: 'index.js, index.ts', first: 'index.js' })]);
});

test('поиск: точки входа нет - в problems причина с именами, которые ищутся, а загрузка называет ожидаемый путь', async (t) => {
  const userData = tmp();
  const builtinDir = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['empty'] } }));
  plugin(builtinDir, 'empty', {});
  const found = discoverPlugins([builtinDir]);
  const home = path.join(builtinDir, 'empty');
  assert.deepEqual(found.problems, [textOf('electron.discover.noEntry', { home, files: ENTRY_NAMES, note: WONT_START })]);
  assert.match(found.entries.get('empty') ?? '', /empty\/index\.mjs$/, 'ядро получает путь первого кандидата, а не id');
  // Режим стенда: угадывание и путь первого кандидата, как у каталога пользователя (поставка не угадывает, её причина - в тесте «точка входа поставки»).
  const kernel = await startPlugins({ userData, builtinDir, builtinMode: 'stand', spawnHost: inlineHosts((entry) => import(entry).then((m: { default: PluginModule }) => m.default)), log: () => {} });
  t.after(() => kernel.unload());
  const failed = kernel.journal.find((e) => e.kind === 'failed' && e.pluginId === 'empty');
  assert.ok(failed?.kind === 'failed' && failed.error.includes(`${home}${path.sep}index.mjs`), 'в журнале путь файла, которого нет');
});

test('каталог пользователя при поставке в builtinDir: угадывание и поведение T-10 прежние - несколько точек входа и пустой каталог в problems, отказ загрузки называет путь первого кандидата', async (t) => {
  const userData = tmp();
  const builtinDir = tmp();
  plugin(builtinDir, 'built', {}, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'both', {}, 'export default {}', 'index.js');
  fs.writeFileSync(path.join(userData, 'plugins', 'both', 'index.ts'), 'export default {}');
  plugin(path.join(userData, 'plugins'), 'empty', {});
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['built', 'both', 'empty'] } }));
  const found = discoverPlugins([builtinDir, path.join(userData, 'plugins')], { strictEntry: [builtinDir] });
  assert.match(found.entries.get('both') ?? '', /both\/index\.js$/);
  assert.match(found.entries.get('empty') ?? '', /empty\/index\.mjs$/, 'путь первого кандидата, а не id');
  assert.equal(found.missing.size, 0, 'причина «нет index.mjs» только у каталога поставки');
  assert.ok(found.problems.some((p) => like('electron.discover.severalEntries', { present: 'index.js, index.ts' }).test(p)));
  assert.ok(found.problems.some((p) => like('electron.discover.noEntry', { files: ENTRY_NAMES, note: WONT_START }).test(p)));
  const kernel = await startPlugins({ userData, builtinDir, userPlugins: true, spawnHost: inlineHosts((entry) => import(entry).then((m: { default: PluginModule }) => ({ ...m.default, activate: () => {} }))), log: () => {} });
  t.after(() => kernel.unload());
  assert.deepEqual([...kernel.active].sort(), ['both', 'built']);
  const failed = kernel.journal.find((e) => e.kind === 'failed' && e.pluginId === 'empty');
  assert.ok(failed?.kind === 'failed' && failed.error.includes(path.join(userData, 'plugins', 'empty', 'index.mjs')), 'в журнале путь файла, которого нет');
});

test('поиск: повтор id внутри одного каталога называет оба каталога плагина, действует первый по имени', () => {
  const user = tmp();
  for (const home of ['b', 'a']) {
    fs.mkdirSync(path.join(user, home));
    fs.writeFileSync(path.join(user, home, 'manifest.json'), JSON.stringify({ id: 'z' }));
    fs.writeFileSync(path.join(user, home, 'index.mjs'), 'export default {}');
  }
  const found = discoverPlugins([user]);
  assert.deepEqual(found.problems, [textOf('electron.discover.duplicateId', { id: 'z', home: path.join(user, 'b'), first: path.join(user, 'a') })]);
});

test('старт с флагом: встроенный плагин активен при одноимённом пользовательском, второй пропущен с записью в problems', async (t) => {
  const userData = tmp();
  const builtinDir = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['pin-lock', 'echo'] } }));
  plugin(builtinDir, 'pin-lock', {}, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'pin-lock', {}, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'echo', {}, 'export default {}');
  const problems: string[] = [];
  const kernel = await startPlugins({ userData, builtinDir, userPlugins: true, spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {}, onProblem: (p) => problems.push(p) });
  t.after(() => kernel.unload());
  assert.deepEqual([...kernel.active].sort(), ['echo', 'pin-lock']);
  assert.ok(!kernel.journal.some((e) => e.pluginId === 'pin-lock' && e.kind === 'rejected'), 'встроенный не отвергнут');
  assert.ok(problems.some((p) => like('electron.discover.duplicateId', { id: 'pin-lock' }).test(p)));
});

test('окно: повтор id пользовательского плагина виден в «Не дошло до ядра», строка встроенного - bundled и active', async (t) => {
  const userData = tmp();
  const builtinDir = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['pin-lock'] } }));
  plugin(builtinDir, 'pin-lock', {}, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'pin-lock', {}, 'export default {}');
  const service = new PluginsService({ changed: () => {}, alert: () => {} }, () => 1000);
  await service.start({ userData, builtinDir, userPlugins: true, spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {} });
  t.after(() => service.unload());
  const snapshot = service.snapshot();
  assert.ok(snapshot.problems.some((p) => like('electron.discover.duplicateId', { id: 'pin-lock' }).test(p)), 'причина пропуска не дошла до окна');
  assert.deepEqual(snapshot.plugins.map((r) => [r.id, r.origin, r.state]), [['pin-lock', 'bundled', 'active']]);
});

test('ST-1003/2, ST-2004/5: старт: плагин из каталога пользователя - сторонний и не попадает в общую группу хоста', async () => {
  const userData = tmp();
  const builtinDir = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['files', 'notes'], hosts: { ui: ['files', 'notes'] } } }));
  plugin(builtinDir, 'files', {}, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'notes', {}, 'export default {}');
  const kernel = await startPlugins({ userData, builtinDir, userPlugins: true, spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {} });
  assert.deepEqual([kernel.hostOf('files'), kernel.hostOf('notes')], ['ui', 'notes']);
  assert.ok(kernel.journal.some((e) => e.kind === 'host-isolated' && e.pluginId === 'notes'));
  await kernel.unload();
});

test('ST-2004/5: признак «из поставки» задаёт каталог установки: манифест, объявивший себя поставкой, отвергнут, сторонний остаётся в своём хосте', async () => {
  const userData = tmp();
  const builtinDir = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['files', 'notes', 'boast'], hosts: { ui: ['files', 'notes', 'boast'] } } }));
  plugin(builtinDir, 'files', {}, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'notes', {}, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'boast', { bundled: true, origin: 'bundled' }, 'export default {}');
  const kernel = await startPlugins({ userData, builtinDir, userPlugins: true, spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {} });
  const boast = kernel.journal.find((e) => e.pluginId === 'boast');
  assert.deepEqual(boast?.kind === 'invalid' && boast.errors, [textOf('manifest.unknownField', { key: 'bundled' }), textOf('manifest.unknownField', { key: 'origin' })], 'поле манифеста признак не задаёт');
  assert.deepEqual(kernel.active, ['files', 'notes']);
  assert.deepEqual([kernel.hostOf('files'), kernel.hostOf('notes')], ['ui', 'notes'], 'встроенный - в группе, сторонний - в своём хосте');
  assert.deepEqual(kernel.journal.flatMap((e) => (e.kind === 'third-party' ? [e.pluginId] : [])), ['notes']);
  await kernel.unload();
});

test('ST-1001/4: политика по умолчанию: каталог пользователя не читается, плагин оттуда не загружен, в журнале причина - его нет среди найденных; в лог идёт подсказка про флаг', async () => {
  const userData = tmp();
  const builtinDir = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['files', 'notes'] } }));
  plugin(builtinDir, 'files', {}, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'notes', {}, 'export default {}');
  const lines: string[] = [];
  const found: string[][] = [];
  const kernel = await startPlugins({ userData, builtinDir, spawnHost: inlineHosts(async () => ({ activate() {} })), log: (l) => lines.push(l), onDiscovered: (d) => found.push([...d.origins.keys()]) });
  assert.deepEqual(found, [['files']], 'каталог пользователя в поиск не попал');
  assert.deepEqual(kernel.active, ['files']);
  assert.ok(kernel.journal.some((e) => e.kind === 'not-found' && e.pluginId === 'notes'));
  assert.ok(!kernel.journal.some((e) => e.kind === 'third-party'));
  assert.ok(lines.some((l) => l.includes('--user-plugins') && l.includes(path.join(userData, 'plugins'))), 'нет подсказки про флаг');
  await kernel.unload();

  // Пустой или отсутствующий каталог подсказки не заслуживает.
  const quiet: string[] = [];
  const clean = tmp();
  const again = await startPlugins({ userData: clean, builtinDir, spawnHost: inlineHosts(async () => ({ activate() {} })), log: (l) => quiet.push(l) });
  assert.ok(!quiet.some((l) => l.includes('--user-plugins')));
  await again.unload();
});

test('ST-1001/4, ST-1001/7, ST-3001/8, ST-3003/5, ST-4005/1: политика с флагом: плагин из каталога пользователя загружен, в журнале third-party, строка окна помечена origin user и показывает права словами', async () => {
  const userData = tmp();
  const builtinDir = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['files', 'notes', 'idle'] } }));
  plugin(builtinDir, 'files', {}, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'notes', { permissions: { shell: ['any'], process: ['git'], pty: ['claude'] } }, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'idle', {}, 'export default {}');
  const service = new PluginsService({ changed: () => {}, alert: () => {} }, () => 1000);
  await service.start({ userData, builtinDir, userPlugins: true, spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {} });
  const snapshot = service.snapshot();
  const row = (id: string) => snapshot.plugins.find((r) => r.id === id);
  assert.equal(row('files')?.origin, 'bundled');
  assert.equal(row('notes')?.origin, 'user');
  assert.equal(row('idle')?.origin, 'user');
  assert.deepEqual(
    row('notes')?.permissions,
    [
      textOf('permission.opensInSystem', { shell: { code: 'permission.anyDocument' }, note: { code: 'permission.ownWritesDocumentsOnly' } }),
      textOf('permission.runsPrograms', { process: 'git' }),
      textOf('permission.runsInTerminal', { pty: 'claude' }),
    ],
    'права словами у стороннего видны',
  );
  assert.equal(snapshot.userPlugins, true);
  const line = snapshot.journal.find((l) => l.subject === 'notes' && l.level === 'warn' && l.text.includes(textOf('status.thirdParty')));
  assert.ok(line, 'в журнале окна нет записи о стороннем плагине');
  assert.deepEqual(line.plugins, ['notes']);
  assert.ok(!snapshot.journal.some((l) => l.subject === 'files' && l.text.includes(textOf('status.thirdParty'))), 'встроенный не помечен');
  await service.unload();

  const off = new PluginsService({ changed: () => {}, alert: () => {} });
  await off.start({ userData: tmp(), builtinDir, spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {} });
  assert.equal(off.snapshot().userPlugins, false);
  assert.ok(off.snapshot().plugins.every((r) => r.origin === 'bundled'));
  await off.unload();
});

test('воркспейс: битый cyborg.json - жалоба, а не отказ; второй старт на том же воркспейсе получает отказ замка', async () => {
  const userData = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), '{');
  const problems: string[] = [];
  const kernel = await startPlugins({ userData, builtinDir: path.join(userData, 'нет'), spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {}, onProblem: (p) => problems.push(p) });
  assert.ok(problems.some((p) => p.includes('cyborg.json')));
  assert.equal(kernel.workspace, path.join(userData, 'workspace.cyborg.json'));
  assert.equal(fs.readFileSync(path.join(userData, 'cyborg.json'), 'utf8'), '{');
  await kernel.unload();
  assert.ok(!fs.existsSync(`${kernel.workspace}.lock`), 'замок не снят');
  // Живой чужой процесс держит замок: родитель тестового процесса.
  fs.writeFileSync(`${kernel.workspace}.lock`, JSON.stringify({ pid: process.ppid }));
  await assert.rejects(startPlugins({ userData, builtinDir: userData, spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {} }), like('electron.workspace.alreadyOpen', { owner: { code: 'electron.workspace.byProcess', params: { owner: process.ppid } } }));
});

test('заголовок окна: имя воркспейса - имя файла, а приложение может назвать своё (StartOptions.workspaceName); видит полный путь', async () => {
  for (const [workspaceName, expected] of [[undefined, 'team.cyws'], [(file: string) => path.basename(file, '.cyws'), 'team']] as const) {
    const userData = tmp();
    const file = path.join(userData, 'team.cyws');
    fs.writeFileSync(file, '{}');
    const kernel = await startPlugins({ userData, workspace: file, builtinDir: path.join(userData, 'нет'), spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {}, ...(workspaceName !== undefined && { workspaceName }) });
    assert.equal(kernel.window.title, `${expected} - Cyborg`);
    await kernel.unload();
  }
});

test('старт: включённый плагин активен, миграция config пишется в settings, раздел plugins не теряется', async () => {
  const userData = tmp();
  const file = path.join(userData, 'cyborg.json');
  const plugins = { enabled: ['greeter'] };
  fs.writeFileSync(file, JSON.stringify({ plugins, settings: { greeter: { name: 'мир' } } }));
  plugin(path.join(userData, 'plugins'), 'greeter', { config: { version: 2 } }, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'idle', {}, 'export default {}');
  const greeter: PluginModule = {
    config: { migrate: (_, d) => ({ who: d.name }) },
    activate(ctx) {
      ctx.log(`привет, ${String(ctx.config?.get().who)}`);
      ctx.log('осторожно', 'warn');
    },
  };
  const lines: string[] = [];
  const levels: string[] = [];
  const kernel = await startPlugins({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => {
      assert.match(entry, /^file:.*greeter\/index\.mjs$/);
      return greeter;
    }),
    log: (line) => lines.push(line),
    onLog: (id, message, level) => levels.push(`${id} [${level}] ${message}`),
  });
  assert.deepEqual(kernel.active, ['greeter']);
  assert.ok(lines.includes('[plugins] greeter: привет, мир'), 'info - без пометки уровня');
  assert.ok(lines.includes('[plugins] greeter [warn]: осторожно'), 'уровень не info - пометка в строке журнала приложения');
  assert.deepEqual(levels, ['greeter [info] привет, мир', 'greeter [warn] осторожно']);
  assert.ok(lines.some((l) => l.includes('"pluginId":"idle","kind":"disabled"')));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { plugins, settings: { greeter: { $version: 2, who: 'мир' } } });
  await kernel.unload();
});

test('старт: onTrace доходит до ядра - запись трассы команды приходит приложению (K-28)', async () => {
  const userData = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['greeter'] } }));
  plugin(path.join(userData, 'plugins'), 'greeter', { commands: ['greeter.hi'] }, 'export default {}');
  const records: TraceRecord[] = [];
  const kernel = await startPlugins({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async () => ({ activate: (ctx) => void ctx.commands.register('greeter.hi', () => 'привет') })),
    log: () => undefined,
    onTrace: (record) => void records.push(record),
  });
  assert.equal(await kernel.run('greeter.hi'), 'привет');
  assert.deepEqual(
    records.map((r) => (r.kind === 'operation' ? [r.caller, r.target, r.callee, r.outcome] : r.kind)),
    [['user', 'command:greeter.hi', 'plugin:greeter', 'ok']],
  );
  await kernel.unload();
});

test('ST-1004/2, ST-1004/4, ST-2003/5, ST-4005/1, ST-6001/7: служба окна: снимок с причиной и журналом, «Включить снова» поднимает не поднявшийся плагин', async (t) => {
  const userData = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['disk'], hosts: { io: ['disk'] } } }));
  plugin(path.join(userData, 'plugins'), 'disk', {}, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'spare', { ui: { views: { main: './ui/ui.js' } } }, 'export default {}');
  fs.mkdirSync(path.join(userData, 'plugins', 'broken'));
  let broken = true;
  let changes = 0;
  const alerts: string[] = [];
  const service = new PluginsService({ changed: () => changes++, alert: (title) => alerts.push(title) }, () => 1000);
  assert.equal(service.snapshot().phase, 'starting');
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async () => ({
      activate() {
        if (broken) throw new Error('нет диска');
      },
    })),
    log: () => {},
  });
  // Без выгрузки упавшая проверка держит слежение, и процесс файла не выходит.
  t.after(() => service.unload());
  const before = service.snapshot();
  assert.equal(before.phase, 'ready');
  assert.equal(before.problems.length, 1);
  assert.deepEqual(before.plugins, [
    { id: 'spare', origin: 'user', state: 'disabled', revivable: false, unloaded: false, commands: [], permissions: [], version: '1.0.0', reason: textOf('status.disabled') },
    { id: 'disk', origin: 'user', state: 'stopped', revivable: true, unloaded: false, commands: [], permissions: [], version: '1.0.0', host: 'io', reason: textOf('status.failed', { hostId: 'io', error: 'нет диска' }) },
  ]);
  // Не включённому в настройках плагину фрейма нет, метка раскладки не склеена с «выключен».
  assert.deepEqual(before.layout, [{ pluginId: 'spare', kind: 'view', name: 'main', area: 'sidebar', order: 1000, mark: 'not-enabled' }]);
  assert.deepEqual(before.journal.at(-1), { at: 1000, subject: 'disk', plugins: ['disk'], text: textOf('status.failed', { hostId: 'io', error: 'нет диска' }), level: 'error' });

  broken = false;
  assert.deepEqual(await service.enable('disk'), {});
  assert.equal(service.snapshot().plugins[1]?.state, 'active');
  const started = service.snapshot().journal.filter((l) => l.subject === 'disk' && like('status.activated', { hostId: 'io' }).test(l.text));
  assert.deepEqual(started.map((l) => [l.plugins, l.level]), [[['disk'], 'info']]);
  assert.equal(started[0]?.text.replace(/\d+/, '0'), textOf('status.activated', { hostId: 'io', ms: 0 }), 'время запуска видно в журнале плагина');
  assert.deepEqual(await service.enable('spare'), { error: textOf('lifecycle.notLoaded', { pluginId: 'spare' }) });
  assert.deepEqual(await service.enable(42), { error: textOf('electron.request.noPluginId') });
  assert.deepEqual(await service.crash('disk'), { error: textOf('electron.process.noHost', { pluginId: 'disk' }) });
  assert.equal(service.snapshot().canHang, false);
  assert.ok(changes > 3);
  assert.deepEqual(alerts, []);
});

test('ST-4005/2: служба окна без включённых плагинов: ядро поднято, ошибки и тревог нет, управление плагинами отвечает', async (t) => {
  const userData = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: [] } }));
  plugin(path.join(userData, 'plugins'), 'spare', {}, 'export default {}');
  const alerts: string[] = [];
  const service = new PluginsService({ changed: () => {}, alert: (title) => alerts.push(title) }, () => 1000);
  await service.start({ userData, builtinDir: path.join(userData, 'нет'), userPlugins: true, spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {} });
  t.after(() => service.unload());
  const snapshot = service.snapshot();
  assert.deepEqual([snapshot.phase, snapshot.error, snapshot.problems], ['ready', undefined, []]);
  assert.deepEqual(snapshot.plugins.map((r) => [r.id, r.state, r.revivable]), [['spare', 'disabled', false]]);
  assert.deepEqual(snapshot.journal.filter((l) => l.level !== 'info'), [], 'в журнале окна нет ни ошибок, ни предупреждений');
  // Окно не рисует кнопок не включённому плагину; важно, что отвечает ядро, а не отказ «ядро не запущено».
  const replies = [await service.disable('spare'), await service.enable('spare'), await service.disablePreview('spare'), await service.run('nope')];
  assert.deepEqual(replies, [
    { error: textOf('lifecycle.notLoaded', { pluginId: 'spare' }) },
    { error: textOf('lifecycle.notLoaded', { pluginId: 'spare' }) },
    { error: textOf('lifecycle.notLoaded', { pluginId: 'spare' }) },
    { error: textOf('command.unknown', { command: 'nope' }) },
  ]);
  assert.deepEqual(alerts, []);
});

test('ST-4005/4: служба окна: поток строк ctx.log выше предела - в журнале окна сводная со счётом пропущенных и выключение «поток строк», плагин остановлен и его можно включить снова', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const userData = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['noisy'] } }));
  plugin(path.join(userData, 'plugins'), 'noisy', {}, 'export default {}');
  let ctx: PluginContext | undefined;
  const lines: string[] = [];
  const alerts: string[][] = [];
  const service = new PluginsService({ changed: () => {}, alert: (title, body) => alerts.push([title, body]), log: (_id, line) => lines.push(line.text) }, () => 1000);
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    os: { dataDir: userData, tempDir: userData, limits: { logRate: 1, logWindowMs: 1000, logFloodMs: 1000 } },
    spawnHost: inlineHosts(async () => ({
      activate(c: PluginContext) {
        ctx = c;
      },
    })),
    log: () => {},
  });
  t.after(() => service.unload());
  ctx?.log('первая');
  ctx?.log('сверх предела', 'error');
  await waitFor('первая строка', () => lines.length === 1);
  t.mock.timers.setTime(1_001_000);
  ctx?.log('после интервала');
  await waitFor('плагин выключен', () => service.snapshot().plugins[0]?.state === 'stopped');
  const snapshot = service.snapshot();
  assert.deepEqual(
    snapshot.journal.filter((l) => l.subject === 'noisy').slice(-2).map((l) => [l.text, l.level]),
    [
      [`${textOf('log.overLimit', { skipped: 1, errors: 1 })}${textOf('log.lastError', { last: 'сверх предела' })}`, 'warn'],
      [textOf('status.logFlood'), 'error'],
    ],
  );
  assert.deepEqual(snapshot.plugins.map((r) => [r.id, r.state, r.revivable]), [['noisy', 'stopped', true]]);
  assert.deepEqual(lines, ['первая']);
  assert.deepEqual(alerts, [[textOf('electron.notice.pluginOff', { pluginId: 'noisy' }), textOf('status.logFlood')]]);
  assert.deepEqual(await service.enable('noisy'), {});
  assert.equal(service.snapshot().plugins[0]?.state, 'active');
});

test('ST-2002/3: служба окна: сочетания с конфликтом, перехват нажатия, лента, выгрузка с зависимым и загрузка обратно', async (t) => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['voice', 'ear'] } }));
  plugin(dir, 'voice', { provides: { 'demo.echo': '1.0' }, commands: ['voice.ping'], keybindings: [{ key: 'CmdOrCtrl+Shift+E', command: 'voice.ping' }] }, 'export default {}');
  plugin(dir, 'ear', { requires: { 'demo.echo': '^1' }, commands: ['ear.hi', 'ear.fail'], keybindings: [{ key: 'CmdOrCtrl+Shift+E', command: 'ear.hi' }] }, 'export default {}');
  const modules: Record<string, PluginModule> = {
    voice: {
      activate(ctx) {
        ctx.contracts.provide('demo.echo', '1.0', { say: async (text: string) => `эхо: ${text}` });
        ctx.commands.register('voice.ping', () => ctx.log('pong'));
      },
    },
    ear: {
      activate(ctx) {
        ctx.commands.register('ear.hi', async () => ctx.log((await ctx.contracts.get('demo.echo', 1)?.say('привет')) ?? 'тишина'));
        ctx.commands.register('ear.fail', () => {
          throw new Error('не вышло');
        });
      },
    },
  };
  const service = new PluginsService({ changed: () => {}, alert: () => {} }, () => 5);
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }),
    platform: 'linux',
    log: () => {},
  });
  // Упавшая проверка не должна оставлять слежение за файлом воркспейса: с ним процесс теста не завершается и CI висит до лимита задачи.
  t.after(() => service.unload());
  const ctrlShiftE = { key: 'E', code: 'KeyE', control: true, alt: false, shift: true, meta: false };

  const own = (keys: readonly KeyRow[]) => keys.filter((k) => k.pluginId !== WINDOW_OWNER);
  assert.deepEqual(own(service.snapshot().keys), [
    { key: 'Ctrl+Shift+E', command: 'ear.hi', pluginId: 'ear', live: true, shadowed: [{ pluginId: 'voice', command: 'voice.ping' }] },
  ]);
  assert.equal(service.press({ ...ctrlShiftE, shift: false }), false, 'свободное сочетание ядро не забирает');
  assert.equal(service.press(ctrlShiftE), true);
  // Запись ear.hi идёт после асинхронного вызова контракта; под нагрузкой фиксированной паузы в 20 мс не хватало.
  await waitFor('две записи ленты', () => service.snapshot().feed.length >= 2);
  assert.deepEqual(
    service.snapshot().feed.map((l) => [l.kind, l.subject, l.text]),
    [
      ['key', 'Ctrl+Shift+E', '→ ear.hi (ear)'],
      ['log', 'ear', 'эхо: привет'],
    ],
  );
  assert.deepEqual(await service.run('ear.fail'), { error: 'не вышло' });
  assert.deepEqual(service.snapshot().feed.at(-1), { at: 5, kind: 'error', subject: 'ear.fail', text: 'не вышло' });

  assert.deepEqual(await service.disable('voice'), {});
  const off = service.snapshot();
  assert.deepEqual(
    off.plugins.map((p) => [p.id, p.state, p.unloaded, p.revivable]),
    [
      ['voice', 'stopped', true, true],
      ['ear', 'stopped', false, false],
    ],
  );
  assert.equal(own(off.keys)[0]?.live, false);
  assert.equal(service.press(ctrlShiftE), false, 'владелец выгружен - нажатие уходит в окно');

  assert.deepEqual(await service.enable('voice'), {});
  assert.deepEqual(
    service.snapshot().plugins.map((p) => [p.id, p.state]),
    [
      ['voice', 'active'],
      ['ear', 'active'],
    ],
  );
});

test('ST-1006/2: нажатие сочетания ленивого плагина будит его, команда исполняется, нажатие не уходит в окно', async (t) => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['pad'] } }));
  plugin(dir, 'pad', { activation: 'lazy', commands: ['pad.open'], keybindings: [{ key: 'F2', command: 'pad.open' }] }, 'export default {}');
  const ran: string[] = [];
  const modules: Record<string, PluginModule> = {
    pad: {
      activate(ctx) {
        ran.push('activate');
        ctx.commands.register('pad.open', () => void ran.push('pad.open'));
      },
    },
  };
  const service = new PluginsService({ changed: () => {}, alert: () => {} }, () => 5);
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }),
    platform: 'linux',
    log: () => {},
  });
  t.after(() => service.unload());
  assert.deepEqual(ran, []);
  assert.equal(service.snapshot().plugins[0]?.state, 'waiting');

  assert.equal(service.press({ key: 'F2', code: 'F2', control: false, alt: false, shift: false, meta: false }), true);
  await waitFor('нажатие разбудило плагин и исполнило команду', () => ran.length === 2);
  assert.deepEqual(ran, ['activate', 'pad.open']);
  assert.equal(service.snapshot().plugins[0]?.state, 'active');
});

test('служба окна: динамическое сочетание кнопки идёт с аргументами и условиями, автоповтор и поле ввода его не запускают, видимость сообщает окно', async (t) => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['buttons'] } }));
  plugin(dir, 'buttons', { commands: { 'buttons.run': { args: ['string'] } }, ui: { views: { main: './ui.js' } } }, 'export default {}');
  const ran: unknown[][] = [];
  const modules: Record<string, PluginModule> = {
    buttons: {
      async activate(ctx) {
        ctx.commands.register('buttons.run', (name) => void ran.push([name]));
        await ctx.keys.register({ key: 'F2', command: 'buttons.run', args: ['build'], when: { visible: true } });
        await ctx.keys.register({ key: 'F3', command: 'buttons.run', args: ['again'], when: { repeat: true, input: 'any' } });
      },
    },
  };
  const service = new PluginsService({ changed: () => {}, alert: () => {} }, () => 5);
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }),
    platform: 'linux',
    log: () => {},
  });
  t.after(() => service.unload());
  const f = (key: string) => ({ key, code: key, control: false, alt: false, shift: false, meta: false });

  assert.equal(service.press(f('F2')), false, 'вид не показан - сочетание молчит');
  service.setViewVisible('buttons', true);
  service.setViewVisible('ghost', true);
  service.setInputFocus('text');
  assert.equal(service.press(f('F2')), false, 'фокус в поле ввода');
  service.setInputFocus('terminal');
  assert.equal(service.press(f('F2'), true), false, 'автоповтор');
  assert.equal(service.press(f('F2')), true, 'терминал - не поле ввода');
  service.setInputFocus('nonsense');
  service.setInputFocus('text');
  assert.equal(service.press(f('F3'), true), true, 'repeat и input: any');
  await waitFor('две выполненные команды', () => ran.length >= 2);
  assert.deepEqual(ran, [['build'], ['again']]);
  assert.deepEqual(
    service.snapshot().keys.filter((k) => k.pluginId === 'buttons').map((k) => [k.key, k.live]),
    [
      ['F2', true],
      ['F3', true],
    ],
  );
});

test('служба окна: видимость приходит по виду, сочетание when.visible у плагина с двумя видами живо, пока виден хоть один (#145)', async (t) => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['panels'] } }));
  plugin(dir, 'panels', { commands: { 'panels.go': {} }, ui: { views: { bar: './bar.js', panel: './panel.js' } } }, 'export default {}');
  const modules: Record<string, PluginModule> = {
    panels: {
      async activate(ctx) {
        ctx.commands.register('panels.go', () => undefined);
        await ctx.keys.register({ key: 'F2', command: 'panels.go', when: { visible: true } });
      },
    },
  };
  const service = new PluginsService({ changed: () => {}, alert: () => {} }, () => 5);
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }),
    platform: 'linux',
    log: () => {},
  });
  t.after(() => service.unload());
  const f2 = { key: 'F2', code: 'F2', control: false, alt: false, shift: false, meta: false };
  service.setViewVisible('panels', true, 'bar');
  service.setViewVisible('panels', true, 'panel');
  service.setViewVisible('panels', false, 'bar');
  assert.equal(service.press(f2), true, 'panel на экране, а сочетание погасло');
  service.setViewVisible('panels', false, 'panel');
  assert.equal(service.press(f2), false, 'виден ни один вид');
  service.setViewVisible('panels', true, 'нет-такого');
  assert.equal(service.press(f2), false, 'вид, которого нет, ядро молча не принимает');
});

test('ST-3005/5: виды: ui.inlineStyles манифеста доходит до PluginUi (CSP вида считается по нему), без флага поля нет', async () => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['styled', 'plain', 'off'] } }));
  plugin(dir, 'styled', { ui: { views: { main: './ui/ui.js' }, inlineStyles: true } }, 'export default {}');
  plugin(dir, 'plain', { ui: { views: { main: './ui/ui.js' } } }, 'export default {}');
  plugin(dir, 'off', { ui: { views: { main: './ui/ui.js' }, inlineStyles: false } }, 'export default {}');
  const service = new PluginsService({ changed: () => {}, alert: () => {}, log: () => {} }, () => 7);
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async () => ({ activate() {} })),
    log: () => {},
  });
  try {
    assert.equal(service.uiOf('styled')?.inlineStyles, true);
    assert.ok(!('inlineStyles' in (service.uiOf('plain') ?? {})), 'без флага поля нет');
    assert.ok(!('inlineStyles' in (service.uiOf('off') ?? {})), 'false - то же, что без флага');
    const found = resolveViewRequest('cyborg-plugin://solo_styled/styled/', (id) => service.uiOf(id));
    assert.equal(found && viewHeaders(found, 'cyborg-plugin://solo_styled/styled/')['content-security-policy'], viewCsp(true), 'ответ вида с флагом: инлайн-стили разрешены');
    const strict = resolveViewRequest('cyborg-plugin://solo_plain/plain/', (id) => service.uiOf(id));
    assert.equal(strict && viewHeaders(strict, 'cyborg-plugin://solo_plain/plain/')['content-security-policy'], viewCsp(false), 'ответ вида без флага: строгая CSP');
  } finally {
    await service.unload();
  }
});

// #160: отказ CSP вида доходит до журнала плагина-владельца (плагин берётся из адреса фрейма), с подсказкой про ui.inlineStyles; чужой id и мусор в аргументах не пишутся.
test('виды: отказ CSP из оболочки - запись в журнале плагина с подсказкой про ui.inlineStyles, мусор и чужой id не пишутся', async () => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['plain'] } }));
  plugin(dir, 'plain', { ui: { views: { main: './ui/ui.js' } } }, 'export default {}');
  const service = new PluginsService({ changed: () => {}, alert: () => {}, log: () => {} }, () => 7);
  await service.start({ userData, builtinDir: path.join(userData, 'нет'), userPlugins: true, spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {} });
  try {
    const csp = `${textOf('status.deniedCsp')}: `;
    const denied = () => service.snapshot().journal.filter((l) => l.text.startsWith(csp));
    service.cspDeniedFrom('plain', 'style-src-elem', 'inline');
    service.cspDeniedFrom('plain', 'connect-src', 'https://evil.example/');
    service.cspDeniedFrom('plain', 42, { не: 'строка' });
    service.cspDeniedFrom('ghost', 'style-src-elem', 'inline');
    const lines = denied();
    assert.equal(lines.length, 2, lines.map((l) => l.text).join('\n'));
    assert.deepEqual(lines.map((l) => l.plugins), [['plain'], ['plain']]);
    assert.equal(lines[0]?.text, `${csp}${textOf('electron.csp.inlineStyle', { directive: 'style-src-elem' })}`);
    assert.match(lines[0].text, /"inlineStyles": true/, 'подсказка называет флаг манифеста');
    assert.ok(lines[1]?.text.startsWith(`${csp}https://evil.example/ (connect-src)`), lines[1]?.text);
    const { kernel } = service as unknown as { readonly kernel: Kernel };
    const codes = kernel.journal.flatMap((e) => (e.kind === 'denied' && e.method === 'csp' ? [e.detailMessage?.code] : []));
    assert.deepEqual(codes, ['electron.csp.inlineStyle', 'electron.csp.blocked']);
  } finally {
    await service.unload();
  }
});

test('виды: адрес у плагина с ui в манифесте и у снятого, лента вида - только свои строки, команда и контракт из вида - только свои', async () => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['face', 'voice'] } }));
  plugin(dir, 'face', { commands: { 'face.hi': {}, 'face.sum': { args: ['number', 'number'] } }, optional: { 'demo.echo': '^1' }, ui: { views: { main: './ui/ui.js' } } }, 'export default {}');
  // Модуль вида лежит на месте: загрузчик проверяет плагин вне поставки (TR-06) и о недостающем файле предупредил бы в ленте плагина.
  fs.mkdirSync(path.join(dir, 'face', 'ui'));
  fs.writeFileSync(path.join(dir, 'face', 'ui', 'ui.js'), 'export default {}');
  plugin(dir, 'voice', { commands: { 'voice.ping': { callers: 'plugins' } }, provides: { 'demo.echo': '1.0' } }, 'export default {}');
  const modules: Record<string, PluginModule> = {
    face: {
      activate(ctx) {
        ctx.commands.register('face.hi', () => ctx.log('привет'));
        ctx.commands.register('face.sum', (a, b) => Number(a) + Number(b));
      },
    },
    voice: {
      activate(ctx) {
        ctx.commands.register('voice.ping', () => ctx.log('pong'));
        ctx.contracts.provide('demo.echo', '1.0', { say: async (text: string) => `эхо: ${text}`, onMessage: () => ({ dispose() {} }) } as never);
      },
    },
  };
  const pushed: [string, string, string | undefined][] = [];
  const service = new PluginsService({ changed: () => {}, alert: () => {}, log: (id, line, group) => pushed.push([id, line.text, group]) }, () => 7);
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }),
    log: () => {},
  });

  assert.deepEqual(service.snapshot().layout, [{ pluginId: 'face', kind: 'view', name: 'main', area: 'sidebar', order: 1000, url: 'cyborg-plugin://solo_face/face/?view=main' }]);
  assert.deepEqual(service.uiOf('face'), { dir: path.join(dir, 'face'), group: 'solo_face', views: { main: './ui/ui.js' } });
  assert.equal(service.uiOf('voice'), undefined);
  assert.deepEqual(service.snapshot().plugins.find((p) => p.id === 'voice')?.permissions, [textOf('permission.callsCommands', { commands: 'voice.ping' })], 'открытые чужим команды - в правах словами');
  assert.deepEqual(service.snapshot().plugins.find((p) => p.id === 'face')?.permissions, []);
  assert.deepEqual(await service.runFor('face', 'face.hi'), {});
  assert.deepEqual(await service.runFor('face', 'face.sum', [2, 3]), { value: 5 });
  assert.deepEqual(await service.runFor('face', 'face.sum', 'x'), { error: textOf('electron.request.argsNotArray', { command: 'face.sum' }) });
  assert.deepEqual(await service.runFor('face', 'constructor'), { error: textOf('electron.request.notOwnCommand', { command: 'constructor', pluginId: 'face' }) });

  assert.deepEqual(service.contractFor('face', 'demo.echo', 1), { value: true });
  assert.deepEqual(await service.callFor('face', 'demo.echo', 1, 'say', ['вид']), { value: 'эхо: вид' });
  assert.match((await service.callFor('voice', 'demo.echo', 1, 'say', ['x'])).error ?? '', like('registry.notRequired', { consumerId: 'voice', contract: 'demo.echo' }), 'вид вызвал контракт, которого нет в манифесте его плагина');
  assert.match(service.contractFor('face', 'demo.chat', 1).error ?? '', like('registry.notRequired', { consumerId: 'face', contract: 'demo.chat' }));
  assert.deepEqual(await service.callFor('face', 'demo.echo', 1, 'constructor', []), { error: textOf('contract.notMethod', { contract: 'demo.echo', member: 'constructor' }) });
  assert.match((await service.callFor('face', 'demo.echo', 1, 'onMessage', [])).error ?? '', /structuredClone/, 'подписка из вида - отказ границы хоста');
  assert.deepEqual(await service.callFor('face', 'demo.echo', '1', 'say', []), { error: textOf('electron.request.contractCallShape') });
  assert.deepEqual(await service.run('voice.ping'), {});
  assert.deepEqual(await service.runFor('face', 'voice.ping'), { error: textOf('electron.request.notOwnCommand', { command: 'voice.ping', pluginId: 'face' }) });
  assert.deepEqual(await service.runFor('face', 42), { error: textOf('electron.request.noCommandName') });
  assert.deepEqual(service.logsOf('face'), [{ at: 7, kind: 'log', subject: 'face', text: 'привет' }]);
  assert.deepEqual(pushed, [
    ['face', 'привет', 'solo_face'],
    ['voice', 'pong', undefined],
  ], 'лог идёт с группой рендера плагина: у плагина без видов её нет');

  assert.deepEqual(await service.disable('voice'), {});
  assert.deepEqual(service.contractFor('face', 'demo.echo', 1), { value: false });
  assert.deepEqual(await service.callFor('face', 'demo.echo', 1, 'say', ['x']), { error: textOf('contract.noProvider', { contract: 'demo.echo' }) });
  assert.deepEqual(await service.disable('face'), {});
  const face = service.snapshot().plugins.find((p) => p.id === 'face');
  assert.equal(face?.state, 'stopped');
  assert.deepEqual(service.snapshot().layout, [{ pluginId: 'face', kind: 'view', name: 'main', area: 'sidebar', order: 1000, mark: 'disabled', url: 'cyborg-plugin://solo_face/face/?view=main' }], 'снятому плагину окно рисует заглушку на месте вида');
  await service.unload();
});

test('ST-3005/1: группы рендера: виды плагинов поставки в одной группе делят origin, адрес несёт плагина; сторонний один, с предупреждением в строке плагина', async () => {
  const userData = tmp();
  const builtinDir = tmp();
  // guest назван в группе duo в config, mine просит duo манифестом: сторонние остаются каждый в своей группе.
  fs.writeFileSync(
    path.join(userData, 'cyborg.json'),
    JSON.stringify({ plugins: { enabled: ['alice', 'bob', 'echo', 'guest', 'mine'], uiGroups: { duo: ['alice', 'bob', 'guest'], 'bad name': ['echo'] } } }),
  );
  const view = { ui: { views: { main: './ui/ui.js' } } };
  for (const id of ['alice', 'bob', 'echo']) plugin(builtinDir, id, view, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'guest', { ui: { views: { main: './ui/ui.js', side: './ui/side.js' } } }, 'export default {}');
  plugin(path.join(userData, 'plugins'), 'mine', { ui: { views: { main: './ui/ui.js' }, group: 'duo' } }, 'export default {}');
  const service = new PluginsService({ changed: () => {}, alert: () => {} }, () => 1);
  await service.start({ userData, builtinDir, userPlugins: true, spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {} });
  try {
    const snapshot = service.snapshot();
    const urls = snapshot.layout.map((e) => [e.pluginId, e.name, e.url]);
    assert.deepEqual(urls, [
      ['alice', 'main', 'cyborg-plugin://duo/alice/?view=main'],
      ['bob', 'main', 'cyborg-plugin://duo/bob/?view=main'],
      ['echo', 'main', 'cyborg-plugin://echo/echo/?view=main'],
      ['guest', 'main', 'cyborg-plugin://solo_guest/guest/?view=main'],
      ['guest', 'side', 'cyborg-plugin://solo_guest/guest/?view=side'],
      ['mine', 'main', 'cyborg-plugin://solo_mine/mine/?view=main'],
    ]);
    assert.deepEqual(snapshot.plugins.map((p) => [p.id, p.group]), [['alice', 'duo'], ['bob', 'duo'], ['echo', 'echo'], ['guest', 'solo_guest'], ['mine', 'solo_mine']]);
    // Предупреждение о группе - у стороннего, которому было с кем делить; у плагина поставки и у одиночки его нет.
    const warning = (id: string) => snapshot.plugins.find((p) => p.id === id)?.groupWarning;
    assert.match(warning('guest') ?? '', like('status.groupIsolated', { group: 'duo', renderGroup: 'guest' }));
    assert.match(warning('mine') ?? '', like('status.groupIsolated', { group: 'duo', renderGroup: 'mine' }));
    assert.equal(warning('alice'), undefined);
    assert.equal(warning('echo'), undefined);
    assert.ok(snapshot.problems.some((p) => p.includes('plugins.uiGroups.bad name')), 'ошибка поля plugins.uiGroups - в «Не дошло до ядра»');
    assert.equal(snapshot.journal.filter((l) => l.plugins.includes('guest') && like('status.groupIsolated').test(l.text)).length, 1);
    // Протокол: плагин обслуживается только под хостом своей группы.
    assert.deepEqual([service.groupOf('alice'), service.groupOf('bob'), service.groupOf('guest'), service.groupOf('nobody')], ['duo', 'duo', 'solo_guest', undefined]);
    assert.equal(service.uiOf('alice')?.group, 'duo');
    assert.equal(service.uiOf('mine')?.group, 'solo_mine');
  } finally {
    await service.unload();
  }
});

test('схема раздела: файл из каталога плагина проверяет config до активации, ссылка наружу - отказ', async () => {
  const userData = tmp();
  const file = path.join(userData, 'cyborg.json');
  fs.writeFileSync(file, JSON.stringify({ plugins: { enabled: ['timer', 'thief'] }, settings: { timer: { minutes: 0 } } }));
  const dir = path.join(userData, 'plugins');
  plugin(dir, 'timer', { config: { version: 1, schema: './config.schema.json' } }, 'export default {}');
  fs.writeFileSync(path.join(dir, 'timer', 'config.schema.json'), JSON.stringify({ type: 'object', properties: { minutes: { type: 'integer', minimum: 1 } } }));
  plugin(dir, 'thief', { config: { version: 1, schema: './s.json' } }, 'export default {}');
  fs.symlinkSync(file, path.join(dir, 'thief', 's.json'));
  assert.throws(() => readSchemaFile(path.join(dir, 'thief'), './s.json'), { message: textOf('electron.files.outsidePlugin') });
  const kernel = await startPlugins({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async () => ({ activate: () => undefined })),
    log: () => undefined,
  });
  assert.deepEqual(kernel.active, []);
  assert.deepEqual(
    kernel.journal.filter((e) => e.kind === 'config'),
    [
      { pluginId: 'thief', kind: 'config', result: { status: 'invalid', errors: [`./s.json: ${textOf('electron.files.outsidePlugin')}`] } },
      { pluginId: 'timer', kind: 'config', result: { status: 'invalid', errors: [textOf('schema.bound', { at: '/minutes', sign: '>=', limit: 1 })] } },
    ],
  );
  await kernel.unload();
});

test('ST-1005/6: plugins.enabled из файла воркспейса без перезапуска: убранный выключается, вернувшийся включается, новый ждёт перезапуска', async (t) => {
  const userData = tmp();
  const ws = path.join(userData, 'w.cyborg.json');
  const write = (enabled: string[]) => fs.writeFileSync(ws, JSON.stringify({ cyborg: 2, plugins: { enabled }, settings: {} }));
  write(['a', 'b']);
  const dir = path.join(userData, 'plugins');
  for (const id of ['a', 'b', 'c']) plugin(dir, id, {}, 'export default {}');
  const problems: string[] = [];
  let applied = 0;
  const kernel = await startPlugins({
    userData,
    workspace: ws,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async () => ({ activate: () => undefined })),
    log: () => undefined,
    onProblem: (p) => problems.push(p),
    onEnabled: () => applied++,
  });
  // Без выгрузки упавший тест держит слежение, и процесс файла не выходит.
  t.after(() => kernel.unload());
  assert.deepEqual(kernel.active, ['a', 'b']);
  write(['a']);
  await waitFor('b выключен', () => applied === 1);
  assert.deepEqual(kernel.active, ['a']);
  write(['a', 'b', 'c']);
  await waitFor('b включён', () => applied === 2);
  assert.deepEqual(kernel.active, ['a', 'b']);
  assert.deepEqual(problems, [textOf('electron.plugins.enabledAfterRestart', { restart: 'c' })]);
});

test('несколько видов: оба адреса в раскладке по порядку манифеста; у плагина без ui видов нет, невключённый помечен', async () => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['duo', 'solo', 'bare'] } }));
  plugin(dir, 'duo', { ui: { views: { main: './ui/main.js', 'side-tree': './ui/tree.js' } } }, 'export default {}');
  plugin(dir, 'solo', { ui: { views: { main: './ui/main.js' } } }, 'export default {}');
  plugin(dir, 'bare', {}, 'export default {}');
  plugin(dir, 'spare', { ui: { views: { main: './ui/main.js' } } }, 'export default {}');
  const service = new PluginsService({ changed: () => {}, alert: () => {} }, () => 1);
  await service.start({ userData, builtinDir: path.join(userData, 'нет'), userPlugins: true, spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {} });
  try {
    const layout = service.snapshot().layout;
    const of = (id: string) => layout.filter((e) => e.pluginId === id).map((e) => [e.name, e.url, e.mark]);
    assert.deepEqual(of('duo'), [
      ['main', 'cyborg-plugin://solo_duo/duo/?view=main', undefined],
      ['side-tree', 'cyborg-plugin://solo_duo/duo/?view=side-tree', undefined],
    ]);
    assert.deepEqual(of('solo'), [['main', 'cyborg-plugin://solo_solo/solo/?view=main', undefined]]);
    assert.deepEqual(of('bare'), []);
    assert.deepEqual(of('spare'), [['main', undefined, 'not-enabled']], 'невключённому окно вид не рисует');
    assert.deepEqual(await service.disable('duo'), {});
    assert.equal(service.snapshot().layout.filter((e) => e.pluginId === 'duo' && e.mark === 'disabled').length, 2, 'снятому окно рисует заглушку на месте видов');
  } finally {
    await service.unload();
  }
});

test('заголовок окна: имя приложения задаёт приложение, адаптер без имени подписывает окно «Cyborg»', async () => {
  const titles: string[] = [];
  for (const appName of [undefined, 'Мой редактор']) {
    const userData = tmp();
    const kernel = await startPlugins({
      userData,
      builtinDir: path.join(userData, 'нет'),
      spawnHost: inlineHosts(async () => ({ activate() {} })),
      log: () => {},
      ...(appName !== undefined && { appName }),
    });
    titles.push(kernel.window.title);
    await kernel.unload();
  }
  assert.deepEqual(titles, ['workspace.cyborg.json - Cyborg', 'workspace.cyborg.json - Мой редактор']);
});

test('канал вида: сообщение главной части уходит событию с плагином и именем вида, сообщение вида - слушателю главной части, отказ ядра - Reply с текстом', async () => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['face'] } }));
  plugin(dir, 'face', { commands: { 'face.push': { args: ['string'] } }, ui: { views: { main: './ui/ui.js' } } }, 'export default {}');
  const heard: unknown[] = [];
  const modules: Record<string, PluginModule> = {
    face: {
      activate(ctx) {
        const channel = ctx.views.channel('main');
        channel.onMessage((m) => void heard.push(m));
        ctx.commands.register('face.push', (text) => channel.post({ text }));
      },
    },
  };
  const delivered: [string, string, unknown][] = [];
  const service = new PluginsService({ changed: () => {}, alert: () => {}, viewMessage: (id, view, message) => void delivered.push([id, view, message]) });
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }),
    log: () => {},
  });
  assert.deepEqual(await service.runFor('face', 'face.push', ['привет']), {});
  assert.deepEqual(delivered, [['face', 'main', { text: 'привет' }]]);
  assert.deepEqual(await service.viewPostFrom('face', 'main', { от: 'вида' }), {});
  assert.deepEqual(heard, [{ от: 'вида' }]);
  assert.match((await service.viewPostFrom('face', 'чужой', 1)).error ?? '', like('view.notInManifest', { pluginId: 'face', view: '"чужой"' }));
  assert.match((await service.viewPostFrom('face', 'main', 'я'.repeat(40_000))).error ?? '', like('view.messageTooLarge', { pluginId: 'face', viewMessage: 65_536 }));
  assert.deepEqual(await service.viewPostFrom('face', 'main', 'жив'), {});
  assert.equal(heard.length, 2);
  assert.deepEqual(await service.disable('face'), {});
  assert.match((await service.viewPostFrom('face', 'main', 1)).error ?? '', like('hostBridge.notActive', { pluginId: 'face' }));
  await service.unload();
});

test('окно и документы: начальный фокус задаёт приложение, просьба reveal доходит до окна с id документа, чужой документ - отказ ядра', async () => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['face'] } }));
  plugin(dir, 'face', { commands: { 'face.focused': {}, 'face.reveal': { args: ['string'] }, 'face.open': {} }, documents: { note: {} } }, 'export default {}');
  const answers: unknown[] = [];
  const modules: Record<string, PluginModule> = {
    face: {
      activate(ctx) {
        ctx.commands.register('face.focused', async () => void answers.push(await ctx.window.focused()));
        ctx.commands.register('face.open', () => ctx.documents.open('note', { title: 'Заметка' }));
        ctx.commands.register('face.reveal', (id) => ctx.documents.reveal(String(id)));
      },
    },
  };
  const revealed: string[] = [];
  const service = new PluginsService({ changed: () => {}, alert: () => {}, revealDocument: (id) => void revealed.push(id) });
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }),
    log: () => {},
    windowFocused: () => false,
  });
  assert.deepEqual(await service.runFor('face', 'face.focused', []), {});
  assert.deepEqual(answers, [false], 'окно без фокуса к запуску ядра: плагин узнаёт это до первого события');
  service.emit({ kind: 'focus', focused: true });
  await service.runFor('face', 'face.focused', []);
  assert.deepEqual(answers, [false, true]);
  const opened = (await service.runFor('face', 'face.open', [])) as { value?: string };
  assert.equal(typeof opened.value, 'string');
  assert.deepEqual(await service.runFor('face', 'face.reveal', [opened.value]), {});
  assert.deepEqual(revealed, [opened.value]);
  assert.match((await service.runFor('face', 'face.reveal', ['чужой'])).error ?? '', like('document.notFound', { id: 'чужой' }));
  assert.deepEqual(revealed, [opened.value], 'отказ ядра до окна не доходит');
  await service.unload();
});

test('ST-2003/9: область вида: просьба reveal доходит до окна с плагином и видом, чужой и модальный вид - отказ ядра до окна', async () => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['face', 'rival'] } }));
  const ui = { views: { main: './ui/ui.js', list: { module: './ui/list.js', area: 'sidebar', title: 'Задачи' }, form: { module: './ui/form.js', area: 'modal' } } };
  plugin(dir, 'face', { commands: { 'face.reveal': { args: ['string'] } }, ui }, 'export default {}');
  plugin(dir, 'rival', { ui: { views: { secret: './ui/secret.js' } } }, 'export default {}');
  const modules: Record<string, PluginModule> = {
    face: { activate: (ctx) => void ctx.commands.register('face.reveal', (view) => ctx.views.reveal(String(view))) },
  };
  const revealed: [string, string][] = [];
  const service = new PluginsService({ changed: () => {}, alert: () => {}, revealView: (id, view) => void revealed.push([id, view]) });
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }),
    log: () => {},
  });
  assert.deepEqual(await service.runFor('face', 'face.reveal', ['list']), {});
  assert.deepEqual(await service.runFor('face', 'face.reveal', ['list']), {});
  assert.deepEqual(revealed, [['face', 'list'], ['face', 'list']], 'повтор доходит: просьба не схлопывается');
  assert.match((await service.runFor('face', 'face.reveal', ['secret'])).error ?? '', like('view.notInManifest', { pluginId: 'face', view: '"secret"' }), 'вид чужого плагина');
  assert.match((await service.runFor('face', 'face.reveal', ['form'])).error ?? '', like('view.noArea', { view: 'form' }));
  assert.equal(revealed.length, 2, 'отказ ядра до окна не доходит');
  await service.unload();
  const bare = new PluginsService({ changed: () => {}, alert: () => {} });
  await bare.start({ userData, builtinDir: path.join(userData, 'нет'), userPlugins: true, spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }), log: () => {} });
  assert.deepEqual(await bare.runFor('face', 'face.reveal', ['list']), {}, 'окно без обработчика: просьба принята и ничего не делает');
  await bare.unload();
});

test('модальное окно плагина: данные видит только его вид, результат вида доходит владельцу, Escape и закрытие окна дают undefined, отказ ядра - Reply с текстом', async () => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['face'] } }));
  plugin(dir, 'face', { commands: { 'face.form': {}, 'face.own': {} }, ui: { views: { main: './ui/ui.js', form: { module: './ui/form.js', area: 'modal', title: 'Форма' } } } }, 'export default {}');
  const modules: Record<string, PluginModule> = {
    face: {
      activate(ctx) {
        ctx.commands.register('face.form', () => ctx.views.modal('form', { data: { имя: 'черновик' } }));
        ctx.commands.register('face.own', () => ctx.views.modal('form', { size: { width: 800 }, escape: 'view' }));
      },
    },
  };
  const service = new PluginsService({ changed: () => {}, alert: () => {} });
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }),
    log: () => {},
  });
  assert.deepEqual(service.modalFor('face', 'form'), {}, 'окна нет - данных нет');
  assert.equal(service.dismissModal(), false, 'Escape без окна странице не отнимается');
  assert.match(service.resizeModalFor('face', 'form', { height: 300 }).error ?? '', like('window.noModalView', { pluginId: 'face' }), 'окна нет - менять нечего');
  const shown = () => service.snapshot().window.modal;

  const result = service.runFor('face', 'face.form', []);
  await waitFor('окно показано', () => shown() !== undefined);
  assert.deepEqual(service.modalFor('face', 'form'), { value: { data: { имя: 'черновик' } } });
  assert.deepEqual(service.modalFor('face', 'main'), {}, 'чужому виду того же плагина данные не отдаются');
  assert.deepEqual(service.modalFor('other', 'form'), {}, 'чужому плагину тоже');
  assert.match(service.closeModalFor('face', 'main', 1).error ?? '', like('window.noModalView', { pluginId: 'face' }));
  assert.equal(service.closeModalFor('face', 7, 1).error, textOf('electron.request.modalViewName'));
  assert.match(service.resizeModalFor('face', 'main', { height: 300 }).error ?? '', like('window.noModalView', { pluginId: 'face' }), 'другому виду окно не принадлежит');
  assert.equal(service.resizeModalFor('face', 7, { height: 300 }).error, textOf('electron.request.modalViewName'));
  assert.match(service.resizeModalFor('face', 'form', { height: 99 }).error ?? '', /100/, 'предел проверяет ядро, текст отказа доходит виду');
  assert.equal(shown()?.contentHeight, undefined);
  assert.deepEqual(service.resizeModalFor('face', 'form', { height: 340 }), {});
  assert.equal(shown()?.contentHeight, 340, 'высота области вида дошла до снимка окна');
  assert.deepEqual(service.closeModalFor('face', 'form', { имя: 'Проект' }), {});
  assert.deepEqual(await result, { value: { имя: 'Проект' } });
  assert.equal(shown(), undefined);

  const escaped = service.runFor('face', 'face.form', []);
  await waitFor('окно показано', () => shown() !== undefined);
  assert.equal(service.dismissModal(), true);
  assert.deepEqual(await escaped, {});

  const own = service.runFor('face', 'face.own', []);
  await waitFor('окно показано', () => shown() !== undefined);
  assert.deepEqual(shown()?.size, { width: 800 }, 'размер автора дошёл до снимка окна');
  assert.equal(shown()?.escape, 'view');
  assert.equal(service.dismissModal(), false, 'Escape оставлен виду: страница получает нажатие, главный процесс его не гасит');
  assert.deepEqual(service.closeModalFor('face', 'form', 'сам'), {}, 'вид закрывает такое окно сам');
  assert.deepEqual(await own, { value: 'сам' });

  const closed = service.runFor('face', 'face.form', []);
  await waitFor('окно показано', () => shown() !== undefined);
  assert.equal(service.cancelModal({ id: -1 }).error, textOf('window.noModal', { id: -1 }));
  assert.match(service.cancelModal('x').error ?? '', /\{ id \}/);
  assert.deepEqual(service.cancelModal({ id: shown()?.id }), {});
  assert.deepEqual(await closed, {});
  await service.unload();
});

// P-07: поставка. Точка входа встроенного плагина - index.mjs и только он; угадывание остаётся плагинам каталога пользователя и режиму стенда.
// Контрольные суммы (delivery.json) на этапе 1 только сообщают о расхождении.

/** Поставка из плагинов с главной частью index.mjs и списком хешей. */
async function delivery(ids: readonly string[]): Promise<string> {
  const dir = tmp();
  for (const id of ids) plugin(dir, id, {}, 'export default {}');
  await writeDelivery(dir);
  return dir;
}

const inline = () => inlineHosts(async () => ({ activate() {} }));

test('точка входа поставки: index.mjs; index.ts и index.js встроенного не угадываются, причина называет найденное; у каталога пользователя угадывание прежнее', () => {
  const builtin = tmp();
  const user = tmp();
  plugin(builtin, 'built', {}, 'export default {}');
  plugin(builtin, 'source', {}, 'export default {}', 'index.ts');
  plugin(builtin, 'bare', {});
  plugin(user, 'dev', {}, 'export default {}', 'index.ts');
  const found = discoverPlugins([builtin, user], { strictEntry: [builtin] });
  assert.deepEqual([...found.entries.keys()].sort(), ['built', 'dev']);
  assert.deepEqual([...found.missing.keys()].sort(), ['bare', 'source']);
  assert.match(found.missing.get('source') ?? '', like('electron.discover.noDeliveryEntry', { entry: 'index.mjs', note: OTHER_ENTRY }));
  assert.match(found.missing.get('bare') ?? '', like('electron.discover.noDeliveryEntry', { entry: 'index.mjs', note: '' }));
  assert.ok(found.problems.some((p) => p.includes(path.join(builtin, 'source')) && p.includes('index.mjs')), 'причина и в problems');
  // Без списка строгих каталогов поведение прежнее: угадывание по трём именам.
  const loose = discoverPlugins([builtin]);
  assert.deepEqual([...loose.entries.keys()].sort(), ['bare', 'built', 'source']);
  assert.match(loose.entries.get('bare') ?? '', /bare\/index\.mjs$/, 'без файла - путь первого кандидата (T-10), отказ загрузки назовёт его');
  assert.equal(loose.missing.size, 0);
  assert.ok(loose.problems.some((p) => p.includes(path.join(builtin, 'bare')) && like('electron.discover.noEntry').test(p)));
});

test('ST-1001/6: старт: встроенный плагин без index.mjs не активируется, в журнале ядра запись failed с понятной причиной, остальные активны', async (t) => {
  const userData = tmp();
  const builtinDir = await delivery(['good']);
  plugin(builtinDir, 'source', {}, 'export default {}', 'index.ts');
  await writeDelivery(builtinDir);
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['good', 'source'] } }));
  const problems: string[] = [];
  const kernel = await startPlugins({ userData, builtinDir, spawnHost: inline(), log: () => {}, onProblem: (p) => problems.push(p) });
  t.after(() => kernel.unload());
  assert.deepEqual(kernel.active, ['good']);
  const failed = kernel.journal.find((e) => e.kind === 'failed' && e.pluginId === 'source');
  assert.ok(failed && 'error' in failed);
  assert.match(failed.error, like('electron.discover.noDeliveryEntry', { entry: 'index.mjs', note: OTHER_ENTRY }));
  assert.ok(problems.some((p) => p.includes('source') && p.includes('index.mjs')));
});

test('режим стенда: точка входа встроенного угадывается (index.ts), контрольные суммы не проверяются и об их отсутствии молчим', async (t) => {
  const userData = tmp();
  const builtinDir = tmp();
  plugin(builtinDir, 'source', {}, 'export default {}', 'index.ts');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['source'] } }));
  const problems: string[] = [];
  const kernel = await startPlugins({ userData, builtinDir, builtinMode: 'stand', spawnHost: inline(), log: () => {}, onProblem: (p) => problems.push(p) });
  t.after(() => kernel.unload());
  assert.deepEqual(kernel.active, ['source']);
  assert.deepEqual(problems, []);
});

test('ST-1001/11: поставка = N плагинов: список каталога равен списку включённых, все активны в хосте builtin, ни одного пропущенного и лишнего; расхождений сумм нет', async (t) => {
  const ids = ['agent', 'files', 'notes', 'sessions', 'tasks', 'terminal'];
  const builtinDir = await delivery(ids);
  const userData = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ids } }));
  const problems: string[] = [];
  const found: string[][] = [];
  const kernel = await startPlugins({ userData, builtinDir, spawnHost: inline(), log: () => {}, onProblem: (p) => problems.push(p), onDiscovered: (d) => found.push([...d.origins.keys()].sort()) });
  t.after(() => kernel.unload());
  assert.deepEqual(found, [ids], 'каталог поставки перечислен списком: ни лишнего, ни пропущенного');
  assert.deepEqual([...kernel.active].sort(), ids);
  assert.deepEqual(ids.map((id) => kernel.hostOf(id)), ids.map(() => 'builtin'));
  assert.ok(!kernel.journal.some((e) => e.kind === 'third-party' || e.kind === 'failed' || e.kind === 'not-found'));
  assert.deepEqual(problems, []);
});

test('ST-1001/5, ST-6001/4: подмена: плагин каталога пользователя с id встроенного отвергнут, встроенный активен и его код тот же, код подмены не выполнен', async (t) => {
  const ids = ['files', 'notes'];
  const builtinDir = await delivery(ids);
  const userData = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ids } }));
  plugin(path.join(userData, 'plugins'), 'files', {}, 'export default { подмена: true }');
  plugin(path.join(userData, 'plugins'), 'notes', {}, 'export default { подмена: true }', 'index.ts');
  const entries: string[] = [];
  const problems: string[] = [];
  const service = new PluginsService({ changed: () => {}, alert: () => {} });
  await service.start({
    userData,
    builtinDir,
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => {
      entries.push(entry);
      return { activate() {} };
    }),
    log: (line) => problems.push(line),
  });
  t.after(() => service.unload());
  assert.deepEqual(entries.map((e) => path.relative(builtinDir, new URL(e).pathname)).sort(), ['files/index.mjs', 'notes/index.mjs'], 'хост получил только файлы поставки');
  assert.deepEqual(service.snapshot().plugins.map((r) => [r.id, r.origin, r.state]), [['files', 'bundled', 'active'], ['notes', 'bundled', 'active']]);
  assert.equal(problems.filter((l) => like('electron.discover.duplicateId').test(l)).length, 2, 'оба отказа в логе');
  assert.ok(service.snapshot().problems.some((p) => like('electron.discover.duplicateId', { id: 'files' }).test(p)));
});

test('ST-1001/6: контрольные суммы: изменённый, пропавший и лишний файл поставки попадают в лог и problems, старт не отказан, плагин активен', async (t) => {
  const builtinDir = await delivery(['files', 'notes']);
  fs.writeFileSync(path.join(builtinDir, 'files', 'index.mjs'), 'export default { изменён: true }');
  fs.rmSync(path.join(builtinDir, 'notes', 'manifest.json'));
  fs.writeFileSync(path.join(builtinDir, 'notes', 'extra.js'), '1');
  const userData = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['files'] } }));
  const lines: string[] = [];
  const problems: string[] = [];
  const kernel = await startPlugins({ userData, builtinDir, spawnHost: inline(), log: (l) => lines.push(l), onProblem: (p) => problems.push(p) });
  t.after(() => kernel.unload());
  assert.deepEqual(kernel.active, ['files'], 'расхождение не отказывает в старте');
  const sums = problems.filter((p) => p.startsWith(textOf('electron.delivery.checksum', { problem: '' })));
  assert.ok(sums.some((p) => p.includes('files/index.mjs') && like('delivery.checksumMismatch').test(p)));
  assert.ok(sums.some((p) => p.includes('notes/manifest.json') && like('delivery.fileMissing').test(p)));
  assert.ok(sums.some((p) => p.includes('notes/extra.js') && p.includes(DELIVERY_FILE)));
  assert.ok(lines.some((l) => l.startsWith(`[plugins] ${textOf('electron.delivery.checksum', { problem: '' })}files/index.mjs`)), 'и в лог главного процесса');
});

test('ST-6001/5: контрольные суммы: нет delivery.json у непустой поставки или он битый - жалоба, старт идёт; пустой и отсутствующий каталог поставки молчат', async () => {
  const builtinDir = tmp();
  plugin(builtinDir, 'files', {}, 'export default {}');
  const userData = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['files'] } }));
  const problems: string[] = [];
  const kernel = await startPlugins({ userData, builtinDir, spawnHost: inline(), log: () => {}, onProblem: (p) => problems.push(p) });
  assert.deepEqual(kernel.active, ['files']);
  assert.ok(problems.some((p) => like('electron.delivery.noList', { dir: builtinDir }).test(p)));
  await kernel.unload();

  fs.writeFileSync(path.join(builtinDir, DELIVERY_FILE), '{ нет');
  const broken: string[] = [];
  const again = await startPlugins({ userData, builtinDir, spawnHost: inline(), log: () => {}, onProblem: (p) => broken.push(p) });
  assert.deepEqual(again.active, ['files']);
  assert.ok(broken.some((p) => like('delivery.unparsed', { deliveryFile: DELIVERY_FILE }).test(p)));
  await again.unload();

  for (const empty of [tmp(), path.join(tmp(), 'нет')]) {
    const quiet: string[] = [];
    const k = await startPlugins({ userData, builtinDir: empty, spawnHost: inline(), log: () => {}, onProblem: (p) => quiet.push(p) });
    assert.ok(!quiet.some((p) => p.includes(DELIVERY_FILE)), `в ${empty} суммы не нужны`);
    await k.unload();
  }
});

test('ST-6001/5: каталог поставки пуст или недоступен: служба окна готова без ошибки и тревог, плагинов поставки нет, управление плагинами работает', async () => {
  for (const builtinDir of [tmp(), path.join(tmp(), 'нет')]) {
    const userData = tmp();
    fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['notes'] } }));
    plugin(path.join(userData, 'plugins'), 'notes', {}, 'export default {}');
    const alerts: string[] = [];
    const service = new PluginsService({ changed: () => {}, alert: (title) => alerts.push(title) }, () => 1000);
    await service.start({ userData, builtinDir, userPlugins: true, spawnHost: inlineHosts(async () => ({ activate() {} })), log: () => {} });
    const snapshot = service.snapshot();
    assert.deepEqual([snapshot.phase, snapshot.error, snapshot.problems], ['ready', undefined, []], builtinDir);
    assert.deepEqual(snapshot.plugins.map((r) => [r.id, r.origin, r.state]), [['notes', 'user', 'active']]);
    assert.deepEqual(await service.disable('notes'), {});
    assert.equal(service.snapshot().plugins.find((r) => r.id === 'notes')?.state, 'stopped');
    assert.deepEqual(await service.enable('notes'), {});
    assert.equal(service.snapshot().plugins.find((r) => r.id === 'notes')?.state, 'active');
    assert.deepEqual(alerts, []);
    await service.unload();
  }
});

test('служба окна: menuKeys приложения - единый реестр с меню; конфликт манифеста виден при загрузке, динамическое занять нельзя, нажатие забирает меню ОС (PL-03)', async (t) => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['finder', 'buttons'] } }));
  plugin(dir, 'finder', { commands: ['finder.open'], keybindings: [{ key: 'CmdOrCtrl+Shift+F', command: 'finder.open' }] }, 'export default {}');
  plugin(dir, 'buttons', { commands: { 'buttons.run': { args: ['string'] } } }, 'export default {}');
  const answers: unknown[] = [];
  const modules: Record<string, PluginModule> = {
    buttons: {
      async activate(ctx) {
        ctx.commands.register('buttons.run', () => undefined);
        // Меню приложения ведёт себя как у Cyborg: Shift+Cmd+X - «Расширения», Cmd+C - роль copy; обе заняты до плагина.
        for (const key of ['CmdOrCtrl+Shift+X', 'CmdOrCtrl+C', 'F4']) {
          try {
            answers.push(await ctx.keys.register({ key, command: 'buttons.run', args: [key] }));
          } catch (error) {
            answers.push((error as { code?: string }).code);
          }
        }
      },
    },
  };
  const lines: string[] = [];
  const service = new PluginsService({ changed: () => {}, alert: () => {} }, () => 5);
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }),
    platform: 'darwin',
    menuKeys: { 'Поиск/Найти': 'CmdOrCtrl+Shift+F', 'Расширения/Магазины': 'CmdOrCtrl+Shift+X', 'Edit/Copy': 'CommandOrControl+C' },
    log: (line) => lines.push(line),
  });
  t.after(() => service.unload());
  const meta = (key: string, code: string, shift = false) => ({ key, code, control: false, alt: false, shift, meta: true });

  assert.deepEqual(answers.slice(0, 2), ['CommandConflict', 'CommandConflict'], 'сочетание меню динамически не занять');
  assert.deepEqual((answers[2] as { active: boolean }).active, true, 'свободная F4 досталась плагину');
  assert.ok(lines.some((l) => l.includes('"kind":"key-conflict"') && l.includes('"pluginId":"finder"') && l.includes('"winner":"cyborg.menu"')), 'конфликт манифеста с меню записан в журнал при загрузке');
  assert.ok(lines.some((l) => l.includes('"kind":"key-conflict"') && l.includes('"pluginId":"buttons"') && l.includes('Shift+Meta+X')), 'отказ динамическому тоже в журнале');
  const rows = service.snapshot().keys;
  const finder = rows.find((k) => k.key === 'Shift+Meta+F');
  assert.deepEqual([finder?.pluginId, finder?.command, finder?.shadowed], [MENU_OWNER, 'Поиск/Найти', [{ pluginId: 'finder', command: 'finder.open' }]]);
  assert.equal(service.press(meta('F', 'KeyF', true)), false, 'нажатие меню ядро не забирает: его обработает меню ОС');
  assert.equal(service.press(meta('c', 'KeyC')), false);
});

test('ST-2004/7: несохранённая правка плагина доходит до службы и вопроса о потере; ноль и выключение плагина снимают, вопрос идёт после запуска ядра', async () => {
  const userData = tmp();
  const dir = path.join(userData, 'plugins');
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['editor'] } }));
  plugin(dir, 'editor', { commands: { 'editor.dirty': { args: ['number'] } } }, 'export default {}');
  const modules: Record<string, PluginModule> = {
    editor: {
      activate(ctx) {
        ctx.commands.register('editor.dirty', (count) => ctx.window.setUnsaved(Number(count), 'a.md'));
      },
    },
  };
  const service = new PluginsService({ changed: () => {}, alert: () => {} });
  assert.equal(service.loss.pending, false, 'ядро не запущено - спрашивать не о чем');
  await service.start({
    userData,
    builtinDir: path.join(userData, 'нет'),
    userPlugins: true,
    spawnHost: inlineHosts(async (entry) => modules[/\/(\w+)\/index\.mjs$/.exec(entry)?.[1] ?? ''] ?? { activate() {} }),
    log: () => {},
  });
  assert.equal(service.loss.pending, false);
  assert.deepEqual(await service.runFor('editor', 'editor.dirty', [2]), {});
  assert.deepEqual(service.unsaved, [{ pluginId: 'editor', count: 2, detail: 'a.md' }]);
  assert.equal(service.loss.pending, true);
  const asked: string[] = [];
  assert.equal(await service.loss.confirm({ action: 'Закрыть' }, (p) => Promise.resolve(asked.push(p.message) > 0 && false)), false);
  assert.deepEqual(asked, [textOf('electron.loss.unsaved', { total: 2 })]);
  assert.deepEqual(await service.runFor('editor', 'editor.dirty', [0]), {});
  assert.deepEqual(service.unsaved, []);
  assert.deepEqual(await service.runFor('editor', 'editor.dirty', [1]), {});
  assert.deepEqual(await service.disable('editor'), {});
  assert.deepEqual(service.unsaved, [], 'выгрузка плагина снимает счёт');
  await service.unload();
});
