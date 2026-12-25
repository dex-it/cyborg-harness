import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext } from '@cyborg-harness/contracts';
import { load } from '../src/loader.ts';
import { inlineHosts } from '../src/transports.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { describePermissions } from '../src/permissions.ts';
import { fakePty } from '../../testing/src/fake-pty.ts';
import { renderMessage } from '../src/messages.ts';
import { textBy } from './message-text.ts';

const { text: say } = textBy(renderMessage);

const posix = process.platform !== 'win32';
const node = process.execPath;
const SECRET = 'ghp_oченьсекретноезначение';
const DUMP = 'process.stdout.write(JSON.stringify(process.env))';
const rule = [{ program: node, args: ['-e'], env: ['OWN'] }];
const manifest = (id: string, permissions: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ id, version: '1.0.0', engines: { cyborg: '^1' }, permissions, ...extra });
const OWNER = manifest('zz-env', { 'env.layer': true, process: rule });
const USER = manifest('app', { process: rule, pty: rule, env: ['CHOSEN', 'DROPPED'], shell: ['https:'] });
const APP_ENV = { PATH: '/usr/bin:/bin', HOME: '/h', LANG: 'C', DROPPED: 'унаследовано', PASSWORD_STORE_DIR: '/store' };

interface Setup {
  readonly manifests?: readonly Record<string, unknown>[];
  /** Что делает чужая `activate`; `app` активируется после владельца, хотя по алфавиту раньше. */
  readonly onActivate?: (ctx: PluginContext) => void;
  readonly limits?: Record<string, number>;
  readonly load?: Record<string, unknown>;
}

async function kernel(setup: Setup = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'cyborg-env-'));
  const contexts = new Map<string, PluginContext>();
  const opened: { url: string; env: Readonly<Record<string, string>> | undefined }[] = [];
  const pty = fakePty();
  const order: string[] = [];
  const manifests = setup.manifests ?? [USER, OWNER];
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async (entry) => ({
      activate: (c: PluginContext) => {
        order.push(entry);
        contexts.set(entry, c);
        if (entry === 'app') setup.onActivate?.(c);
        return undefined;
      },
    })),
    entry: (m) => m.id,
    enabled: manifests.map((m) => String(m.id)),
    manifests,
    ...setup.load,
    os: {
      dataDir: path.join(root, 'data'),
      tempDir: path.join(root, 'temp'),
      env: APP_ENV,
      pty,
      limits: setup.limits,
      shell: { openPath: () => Promise.resolve(), openExternal: (url, env) => Promise.resolve(void opened.push({ url, env })) },
    },
  });
  const ctx = (id: string) => {
    const found = contexts.get(id);
    assert.ok(found, `${id} не активирован: ${JSON.stringify(k.journal)}`);
    return found;
  };
  const dump = async (id: string, env?: Record<string, string>) => JSON.parse((await ctx(id).os.process!.run(node, ['-e', DUMP], env && { env })).stdout) as Record<string, string>;
  return {
    k,
    ctx,
    dump,
    pty,
    opened,
    order,
    root,
    [Symbol.asyncDispose]: async () => {
      await k.unload();
      await rm(root, { recursive: true, force: true });
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 100));

test('ST-3002/10: слой окружения идёт в process и pty всех плагинов, env.get и открытие адреса; свои значения вызова сильнее', { skip: !posix }, async () => {
  await using s = await kernel();
  assert.deepEqual(s.order, ['zz-env', 'app'], 'владелец слоя активируется первым');
  const layer = s.ctx('zz-env').os.envLayer!;
  await layer.set({ set: { CHOSEN: SECRET, OWN: 'из слоя' }, unset: ['DROPPED', 'LANG'] });
  const got = await s.dump('app');
  assert.deepEqual([got.CHOSEN, got.DROPPED, got.LANG, got.OWN, got.PASSWORD_STORE_DIR], [SECRET, undefined, undefined, 'из слоя', undefined]);
  assert.equal((await s.dump('app', { OWN: 'вызова' })).OWN, 'вызова');
  await s.ctx('app').os.pty!.spawn({ program: node, args: ['-e', DUMP], cols: 80, rows: 24 });
  const env = s.pty.procs.at(-1)!.options.env;
  assert.deepEqual([env.CHOSEN, env.DROPPED, env.LANG], [SECRET, undefined, undefined]);
  assert.deepEqual([await s.ctx('app').os.env!.get('CHOSEN'), await s.ctx('app').os.env!.get('DROPPED')], [SECRET, undefined]);
  await s.ctx('app').os.shell!.openExternal!('https://example.org/');
  assert.deepEqual([s.opened[0]?.env?.CHOSEN, s.opened[0]?.env?.DROPPED, s.opened[0]?.env?.PASSWORD_STORE_DIR], [SECRET, undefined, '/store']);
  assert.equal(process.env.CHOSEN, undefined, 'окружение приложения не меняется');
});

test('ST-3002/11: слой задаёт только плагин с правом; имена без значений; значений нет в журнале; выгрузка снимает слой', { skip: !posix }, async () => {
  const trace: unknown[] = [];
  await using s = await kernel({ load: { traceArgs: true, onTrace: (r: unknown) => void trace.push(r) } });
  const layer = s.ctx('zz-env').os.envLayer!;
  assert.equal(s.ctx('app').os.envLayer, undefined);
  assert.deepEqual(await layer.names(), ['DROPPED', 'HOME', 'LANG', 'PASSWORD_STORE_DIR', 'PATH']);
  await layer.set({ set: { CHOSEN: SECRET } });
  await assert.rejects(layer.set({ set: { 'плохое имя': SECRET } }), (e: Error & { code?: string }) => e.code === 'Invalid' && !e.message.includes(SECRET));
  s.ctx('app').log(`утечка ${SECRET}`);
  await tick();
  assert.ok(trace.length > 0);
  assert.ok(!JSON.stringify([s.k.journal, trace]).includes(SECRET), 'значение слоя в журнале или трассе');
  assert.equal((await s.dump('zz-env')).PASSWORD_STORE_DIR, '/store', 'программы владельца получают всё окружение: из него вычисляются значения');
  assert.equal((await s.dump('app')).CHOSEN, SECRET);
  await s.k.disable('zz-env');
  const after = await s.dump('app');
  assert.deepEqual([after.CHOSEN, after.DROPPED], [undefined, undefined]);
  assert.ok(describePermissions({ 'env.layer': true }).includes(say('permission.changesEnv')));
});

test('ST-3002/12: запуски ждут первого set владельца, не дольше предела; отменённый не запускается', { skip: !posix }, async () => {
  let early: Promise<string> | undefined;
  await using s = await kernel({ onActivate: (c) => void (early = c.os.process!.run(node, ['-e', DUMP]).then((r) => r.stdout)) });
  let done = false;
  void early!.then(() => (done = true));
  const abort = new AbortController();
  const cancelled = s.ctx('app').os.process!.run(node, ['-e', DUMP], { signal: abort.signal });
  await tick();
  assert.equal(done, false, 'программа запущена раньше слоя');
  assert.equal((await s.dump('zz-env')).HOME, '/h', 'свои программы владелец не ждёт');
  abort.abort();
  await assert.rejects(cancelled, { code: 'Cancelled' });
  await s.ctx('zz-env').os.envLayer!.set({ set: { CHOSEN: 'после вычисления' } });
  assert.match(await early!, /после вычисления/);

  const lines: string[] = [];
  await using slow = await kernel({ limits: { envLayerWaitMs: 200 }, load: { onLog: (pluginId: string, message: string) => void lines.push(`${pluginId}: ${message}`) } });
  assert.equal((await slow.dump('app')).CHOSEN, undefined, 'владелец молчит: запуск идёт без слоя');
  assert.ok(lines.some((l) => l.startsWith(`zz-env: ${say('context.envLayerTimeout')}`)), lines.join());
});

test('ST-3002/13: env.layer - только плагину поставки, без requires, optional и ленивой активации', async () => {
  await using s = await kernel({ load: { bundled: ['app'] } });
  const reasons = JSON.stringify(s.k.journal.filter((e) => 'pluginId' in e && e.pluginId === 'zz-env'));
  assert.match(reasons, /delivery-only/);
  assert.deepEqual(s.order, ['app']);
  for (const [extra, refusal] of [
    [{ requires: { 'a.b': '^1' } }, say('manifest.envLayerConflict', { field: 'requires' })],
    [{ optional: { 'a.b': '^1' } }, say('manifest.envLayerConflict', { field: 'optional' })],
    [{ activation: 'lazy' }, say('manifest.envLayerLazy')],
  ] as const) {
    await using bad = await kernel({ manifests: [USER, manifest('zz-env', { 'env.layer': true }, extra)] });
    assert.ok(JSON.stringify(bad.k.journal).includes(JSON.stringify(refusal).slice(1, -1)), JSON.stringify(bad.k.journal));
    assert.deepEqual(bad.order, ['app']);
  }
});
