import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forkHosts } from '@cyborg-harness/core';
import type { SpawnHost } from '@cyborg-harness/core';
import { PluginsService } from '../src/plugins.ts';
import { monitorResources, parseFootprints, parseProcStatCpuMs, parsePs, readProcesses, type ProcessReading } from '../src/resources.ts';
import type { ResourceUsage } from '../src/snapshot.ts';
import { viewProcesses } from '../src/view-frames.ts';
import { viewOrigin, viewUrl } from '../src/view-protocol.ts';
import { waitFor } from './wait-for.ts';

const posix = process.platform === 'linux' || process.platform === 'darwin';

/** Кадр вида как его отдаёт главный процесс: адрес, origin и процесс рендера. */
const frame = (group: string, pluginId: string, view: string, osProcessId: number) => ({ url: viewUrl(group, pluginId, view), origin: viewOrigin(group), osProcessId });

const groups = (of: Record<string, string>) => ({ groupOf: (pluginId: string) => of[pluginId] });

test('/proc/<pid>/stat: время процессора - utime и stime в тиках; имя процесса с пробелами и скобками поля не сдвигает', () => {
  const stat = '42 (Web (Content) 1) S 1 42 42 0 -1 4194560 100 0 0 0 150 50 0 0 20 0 1 0 100 1000 100';
  assert.equal(parseProcStatCpuMs(stat), 2000);
  assert.equal(parseProcStatCpuMs(''), undefined);
});

test('ps macOS: RSS в КиБ и время «минуты:секунды.сотые», минуты больше часа', () => {
  assert.deepEqual([...parsePs('  101  69344   0:00.06\n 2002    960 123:45.50\nмусор\n')], [
    [101, { rssKb: 69344, cpuMs: 60 }],
    [2002, { rssKb: 960, cpuMs: 7_425_500 }],
  ]);
});

test('footprint macOS: значение по pid из заголовка раздела, имя с пробелами и скобками; итог без pid не берётся', () => {
  const output = [
    '======',
    'Cyborg Playground Helper (Renderer) [501]: 64-bit    Footprint: 2097152 B (16384 bytes per page)',
    '======',
    'zsh [7]: 64-bit    Footprint: 1024 B (16384 bytes per page)',
    'Summary Footprint: 2098176 B',
  ].join('\n');
  assert.deepEqual([...parseFootprints(output)], [
    [501, 2048],
    [7, 1],
  ]);
});

test('чтение процесса: свой pid отдаёт память и процессорное время, несуществующего в ответе нет', { skip: !posix }, async () => {
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((resolve) => gone.once('exit', resolve));
  const readings = await readProcesses([process.pid, gone.pid!]);
  const own = readings.get(process.pid);
  assert.ok(own?.memory && own.memory.kb > 1024, `память: ${JSON.stringify(own)}`);
  assert.equal(own.memory.measure, process.platform === 'linux' ? 'pss' : 'footprint');
  assert.ok(own.cpuMs !== undefined && own.cpuMs > 0, `процессор: ${JSON.stringify(own)}`);
  assert.equal(readings.has(gone.pid!), false);
});

test('замер по кругу: процессор - доля ядра между замерами; на первом замере и после смены владельца pid его нет; остановка прекращает замеры', async () => {
  const cpu = [1000, 1500, 200, 200];
  let turn = 0;
  let time = 0;
  const published: ResourceUsage[] = [];
  const stop = monitorResources({
    interval: 1,
    clock: () => (time += 1000),
    targets: () => ({ hosts: [{ host: 'c', pid: 10, plugins: ['alice', 'bob'] }], views: [{ pid: 11, views: [{ pluginId: 'alice', view: 'main' }] }] }),
    read: async (pids): Promise<Map<number, ProcessReading>> => {
      assert.deepEqual([...pids], [10, 11]);
      const cpuMs = cpu[turn++] ?? 200;
      return new Map([[10, { cpuMs, memory: { kb: 2048, measure: 'pss' } }]]);
    },
    publish: (usage) => {
      published.push(usage);
      if (published.length === cpu.length) stop();
    },
  });
  await waitFor('четыре замера', () => published.length === cpu.length);
  assert.deepEqual(published.flatMap((u) => u.hosts.map((h) => h.cpu)), [undefined, 50, undefined, 0]);
  assert.deepEqual(published.at(1)?.hosts, [{ host: 'c', pid: 10, plugins: ['alice', 'bob'], memory: { kb: 2048, measure: 'pss' }, cpu: 50 }]);
  // Процесса вида читатель не отдал: строка остаётся, значений в ней нет.
  assert.deepEqual(published.at(1)?.views, [{ pid: 11, views: [{ pluginId: 'alice', view: 'main' }] }]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(turn, cpu.length, 'после остановки замеров нет');
});

test('виды по процессам рендера: виды одной группы - в одном процессе; окно и чужая страница внутри вида не виды', () => {
  const of = groups({ alice: 'duo', bob: 'duo', echo: 'echo' });
  const frames = [
    { url: 'file:///index.html', origin: 'file://', osProcessId: 1 },
    frame('duo', 'alice', 'main', 20),
    frame('duo', 'bob', 'main', 20),
    frame('echo', 'echo', 'main', 30),
    frame('echo', 'echo', 'overlay', 30),
    { url: 'https://example.test/', origin: 'https://example.test', osProcessId: 40 },
    // Адрес называет плагин не из своей группы: это не вид.
    { url: viewUrl('echo', 'alice', 'main'), origin: viewOrigin('echo'), osProcessId: 50 },
  ];
  assert.deepEqual(viewProcesses(frames, of), [
    { pid: 20, views: [{ pluginId: 'alice', view: 'main' }, { pluginId: 'bob', view: 'main' }] },
    { pid: 30, views: [{ pluginId: 'echo', view: 'main' }, { pluginId: 'echo', view: 'overlay' }] },
  ]);
});

function plugin(dir: string, id: string): void {
  fs.mkdirSync(path.join(dir, id), { recursive: true });
  fs.writeFileSync(path.join(dir, id, 'manifest.json'), JSON.stringify({ id, version: '1.0.0', engines: { cyborg: '^1' } }));
  fs.writeFileSync(path.join(dir, id, 'index.mjs'), 'export default { activate() {} }');
}

/** Процесс-заместитель рендера вида: настоящий pid, чтобы замер читал настоящий процесс. */
function renderer(t: TestContext): number {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  return child.pid!;
}

test('ST-4005/3: снимок службы окна несёт память и процессор хоста с тремя плагинами и вида; значение хоста одно, не поделённое; окно не перерисовывается целиком', { skip: !posix }, async (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-resources-'));
  const builtinDir = path.join(userData, 'builtin');
  for (const id of ['one', 'two', 'three']) plugin(builtinDir, id);
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled: ['one', 'two', 'three'], hosts: { shared: ['one', 'two', 'three'] } } }));

  const pids = new Map<string, number>();
  const fork = forkHosts({ silent: true });
  const spawnHost: SpawnHost = (hostId, request) => {
    const handle = fork(hostId, request);
    if (handle.pid !== undefined) pids.set(hostId, handle.pid);
    return handle;
  };
  let changes = 0;
  const events: ResourceUsage[] = [];
  const service = new PluginsService({ changed: () => changes++, alert: () => {}, resources: (usage) => events.push(usage) });
  await service.start({ userData, builtinDir, spawnHost, pidOf: (host) => pids.get(host), log: () => {} });
  t.after(() => service.unload());
  assert.equal(service.snapshot().resources, undefined, 'до замера значений нет');
  assert.deepEqual(service.hostProcesses(), [{ host: 'shared', pid: pids.get('shared'), plugins: ['one', 'three', 'two'] }]);

  const pid = renderer(t);
  const before = changes;
  const stop = monitorResources({
    interval: 100,
    targets: () => ({ hosts: service.hostProcesses(), views: viewProcesses([frame('one', 'one', 'main', pid)], groups({ one: 'one' })) }),
    publish: (usage) => service.setResources(usage),
  });
  t.after(stop);
  const usage = await waitFor('второй замер с процессором', () => {
    const resources = service.snapshot().resources;
    return resources?.hosts[0]?.cpu !== undefined && resources.views[0]?.cpu !== undefined ? resources : undefined;
  });
  stop();
  assert.equal(usage.hosts.length, 1);
  for (const row of [usage.hosts[0], usage.views[0]]) {
    assert.ok(row?.memory && row.memory.kb > 1024, `память: ${JSON.stringify(row)}`);
    assert.ok(row.cpu !== undefined && row.cpu >= 0, `процессор: ${JSON.stringify(row)}`);
  }
  assert.equal(usage.views[0]?.pid, pid);
  assert.ok(events.length >= 2 && events.some((e) => e.at >= usage.at), 'замеры уходят событием окну');
  assert.equal(changes, before, 'замер не зовёт changed: окно и меню целиком не перерисовываются');
});

test('расход процессов - только документу окна: у моста вида его нет, снимок отдаёт канал окна', () => {
  const read = (file: string) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', file), 'utf8');
  const preload = read('preload.ts');
  const bridge = preload.slice(preload.indexOf('export function viewBridge'));
  assert.ok(bridge.length > 0 && bridge.length < preload.length);
  assert.doesNotMatch(bridge, /plugins:resources|plugins:snapshot|onResources/);
  assert.match(read('channels.ts'), /windowChannel\('plugins:snapshot'/);
  assert.match(read('window.ts'), /win\.webContents\.send\('plugins:resources'/);
  assert.doesNotMatch(read('window.ts'), /frame\.send\('plugins:resources'/);
});
