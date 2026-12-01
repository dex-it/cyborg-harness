import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { PluginContext } from '@cyborg-harness/contracts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { load, type LoadOptions } from '../src/loader.ts';
import type { PluginModule } from '../src/plugin.ts';
import { inlineHosts } from '../src/transports.ts';

// #277: главная часть не могла показать область своего вида - кнопка «К #N в списке» подсвечивала строку в виде, который человек не видел.
const manifest = (id: string, fields: Record<string, unknown> = {}) => ({ id, version: '1.0.0', engines: { cyborg: '^1' }, ...fields });
const views = {
  main: './main.js',
  side: { module: './side.js', area: 'sidebar', title: 'Задачи' },
  form: { module: './form.js', area: 'modal', title: 'Форма' },
};
const pinManifest = () =>
  manifest('pin', { commands: { 'pin.lock': { args: ['boolean'] }, 'pin.unlock': {} }, permissions: { 'ui.lock': true }, ui: { overlay: './lock.js' } });
const pin: PluginModule = {
  activate(ctx) {
    ctx.commands.register('pin.lock', async (hide) => {
      await ctx.os.ui?.lock({ hideNotifications: hide === true });
    });
    ctx.commands.register('pin.unlock', async () => {
      await (await ctx.os.ui?.lock())?.release();
    });
    return undefined;
  },
};

/** Плагины с ctx наружу: `a` и `b` с видами, `pin` - замок окна; `revealed` - то, что ядро передало приложению. */
async function start(options: Partial<Omit<LoadOptions, 'apiVersion' | 'spawnHost'>> = {}, manifests: Record<string, unknown>[] = []) {
  const contexts = new Map<string, PluginContext>();
  const revealed: [plugin: string, view: string][] = [];
  const grab: PluginModule = {
    activate(ctx) {
      contexts.set(ctx.pluginId, ctx);
      return undefined;
    },
  };
  const modules: Record<string, PluginModule> = { a: grab, b: grab, pin };
  const dir = mkdtempSync(path.join(tmpdir(), 'cyborg-views-reveal-'));
  const k = await load({
    apiVersion: PLUGIN_API_VERSION,
    spawnHost: inlineHosts(async (entry) => {
      const mod = modules[entry];
      if (!mod) throw new Error(`нет модуля ${entry}`);
      return mod;
    }),
    os: { dataDir: dir, tempDir: dir },
    enabled: ['a', 'b', 'pin'],
    manifests: manifests.length > 0 ? manifests : [manifest('a', { ui: { views } }), manifest('b', { ui: { views: { other: './other.js', main: './main.js' } } }), pinManifest()],
    bundled: ['a', 'b', 'pin'],
    onViewReveal: (pluginId, view) => void revealed.push([pluginId, view]),
    ...options,
  });
  const ctx = (id: string): PluginContext => {
    const found = contexts.get(id);
    assert.ok(found, `${id} не активирован`);
    return found;
  };
  return { k, ctx, revealed };
}

test('ST-2003/9: ctx.views.reveal просит окно показать область вида своего плагина; каждая просьба доходит, повтор не схлопывается', async () => {
  const { k, ctx, revealed } = await start();
  const a = ctx('a').views;
  await a.reveal('side');
  await a.reveal('main');
  await a.reveal('side');
  assert.deepEqual(revealed, [['a', 'side'], ['a', 'main'], ['a', 'side']], 'человек мог уйти на другую вкладку: повтор возвращает его, поэтому не схлопывается');
  await ctx('b').views.reveal('other');
  assert.deepEqual(revealed.at(-1), ['b', 'other'], 'просьба несёт плагин, которого назвал ядро, а не плагин из аргументов');
  await k.unload();
});

test('ST-2003/9: ctx.views.reveal: вид другого плагина и неизвестный вид - Invalid, окно не тронуто; не строка и модальный вид тоже', async () => {
  const { k, ctx, revealed } = await start();
  const a = ctx('a').views;
  await assert.rejects(a.reveal('other'), { code: 'Invalid' }, 'вид есть у плагина b, у a его нет');
  await assert.rejects(a.reveal('нет'), { code: 'Invalid' });
  await assert.rejects(a.reveal(undefined as never), { code: 'Invalid' });
  await assert.rejects(a.reveal(7 as never), { code: 'Invalid' });
  await assert.rejects(a.reveal('constructor'), { code: 'Invalid' }, 'имя из прототипа - не вид');
  await assert.rejects(a.reveal('form'), { code: 'Invalid' }, 'модальное окно места в раскладке не имеет: его показывает ctx.views.modal');
  await assert.rejects(a.reveal('overlay'), { code: 'Invalid' }, 'экран замка - не область');
  assert.deepEqual(revealed, [], 'отказ ядра до приложения не доходит');
  await a.reveal('side');
  assert.deepEqual(revealed, [['a', 'side']], 'после отказов канал работает');
  await k.unload();
});

test('ST-2003/9: ctx.views.reveal: приложение без обработчика и вид без объявленной области - просьба принята и ничего не делает', async () => {
  const { k, ctx } = await start({ onViewReveal: undefined });
  await ctx('a').views.reveal('side');
  await ctx('a').views.reveal('main');
  await k.unload();
});

test('ST-2003/9: ctx.views.reveal под чужим замком окна - Unavailable и окно не тронуто, после снятия замка работает; свой замок плагину не мешает', async () => {
  const { k, ctx, revealed } = await start();
  await k.run('pin.lock', false);
  await assert.rejects(ctx('a').views.reveal('side'), { code: 'Unavailable' });
  assert.deepEqual(revealed, []);
  await k.run('pin.unlock');
  await ctx('a').views.reveal('side');
  assert.deepEqual(revealed, [['a', 'side']]);
  await k.unload();
});

test('ST-2003/9: ctx.views.reveal: обработчик приложения, бросивший исключение, не роняет плагин; после выгрузки просьба отклонена', async () => {
  const { k, ctx } = await start({
    onViewReveal: () => {
      throw new Error('окно закрыто');
    },
  });
  const views = ctx('a').views;
  await assert.rejects(views.reveal('side'), { code: 'Remote' }, 'сбой приложения - отказ просьбы, а не молчание');
  assert.deepEqual(k.active.toSorted(), ['a', 'b', 'pin'], 'плагин цел');
  await k.unload();
  await assert.rejects(views.reveal('side'));
});
