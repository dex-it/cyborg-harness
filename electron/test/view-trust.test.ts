import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { inlineHosts, type PluginModule } from '@cyborg-harness/core';
import { generateSigningKey, hashFiles, renderIntegrity, signIntegrity, type SigningKey } from '@cyborg-harness/core/integrity';
import { PluginsService, type ServiceOptions } from '../src/plugins.ts';
import { textOf } from './message-like.ts';

// Что получает вид: файлы и мост - только после проверки происхождения и пока плагин не выключен; кадры, которым выдавался звук, пересоздаёт документ окна.

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const ipc = new Map<string, Handler>();
Object.assign(globalThis, { viewTrustIpc: ipc });
// channels.ts берёт из electron то, чего в Node нет: на время импорта подставляем модуль, который только запоминает обработчики.
const stub = `
const ipc = globalThis.viewTrustIpc;
export const ipcMain = { handle: (c, f) => ipc.set(c, f), on: (c, f) => ipc.set(c, f) };
export const BrowserWindow = { fromWebContents: () => undefined };
export const dialog = {}; export const nativeTheme = {}; export const protocol = {};
export const nativeImage = { createFromBitmap: () => ({}) };
export const screen = { getCursorScreenPoint: () => ({ x: 0, y: 0 }) };
export class MessageChannelMain {}`;
const hooks = registerHooks({
  resolve: (specifier, context, next) => (specifier === 'electron' ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true } : next(specifier, context)),
});
const { registerViewChannels, registerWindowChannels } = await import('../src/channels.ts').finally(() => {
  hooks.deregister();
});

const NOW = Date.parse('2026-12-23T12:00:00Z');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-view-trust-'));
const importer = (entry: string) => import(entry).then((m: { default: PluginModule }) => m.default);
const frameOf = (plugin: string, url = `cyborg-plugin://solo_${plugin}/${plugin}/?view=main`) => ({ url, origin: `cyborg-plugin://solo_${plugin}` });
const call = async (channel: string, plugin: string, ...args: unknown[]) => (await ipc.get(channel)?.({ senderFrame: frameOf(plugin) }, ...args)) as { value?: unknown; error?: string };
const page = (plugin: string, file = '') => `cyborg-plugin://solo_${plugin}/${plugin}/${file}`;

interface Given {
  readonly manifest?: Record<string, unknown>;
  readonly key?: SigningKey;
}

function plugin(dir: string, id: string, { manifest = {}, key }: Given = {}): string {
  const home = path.join(dir, id);
  const files: Record<string, string> = {
    'manifest.json': JSON.stringify({ id, version: '1.0.0', engines: { cyborg: '^1' }, ui: { views: { main: './ui.js' } }, ...manifest }),
    'index.mjs': 'export default { activate() {} };\n',
    'ui.js': 'export function mount() {}\n',
  };
  fs.mkdirSync(home, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(home, name), text);
  if (key !== undefined) {
    const map = new Map(Object.entries(files).map(([name, text]) => [name, Buffer.from(text)]));
    fs.writeFileSync(path.join(home, 'integrity.json'), renderIntegrity(signIntegrity({ id, version: '1.0.0', files: hashFiles(map), notAfter: new Date(NOW + 86_400_000) }, key.secretKey)));
  }
  return home;
}

async function start(t: { after(fn: () => unknown): void }, enabled: string[], fill: (dir: string) => void, extra: Partial<ServiceOptions> = {}) {
  const userData = tmp();
  fs.writeFileSync(path.join(userData, 'cyborg.json'), JSON.stringify({ plugins: { enabled } }));
  const dir = path.join(userData, 'plugins');
  fill(dir);
  const service = new PluginsService({ changed: () => {}, alert: () => {} }, () => NOW);
  await service.start({ userData, builtinDir: path.join(userData, 'нет'), userPlugins: true, spawnHost: inlineHosts(importer), log: () => {}, ...extra });
  t.after(() => service.unload());
  return { service, dir, userData };
}

const state = (service: PluginsService, id: string) => service.snapshot().plugins.find((p) => p.id === id)?.state;

test('ST-3005/15: вид плагина без подписи не отдаётся и мост ему закрыт - и у ленивого, до первой активации', async (t) => {
  const { service } = await start(t, ['lazy'], (dir) => plugin(dir, 'lazy', { manifest: { activation: 'lazy' } }), { trust: { releaseKeys: [], now: () => NOW } });
  registerViewChannels({ plugins: service, dragRoot: () => '/' });
  assert.equal(service.uiOf('lazy'), undefined, 'непроверенный пакет');
  assert.equal((await call('view:state', 'lazy', 'main')).error, textOf('electron.channel.notView'));
  assert.equal(await service.resolveView(page('lazy', 'ui.js')), undefined);
  assert.equal(await service.resolveView(page('lazy')), undefined);
  assert.equal((await call('view:state', 'lazy', 'main')).error, textOf('electron.channel.notView'));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(state(service, 'lazy'), 'stopped', 'отказ проверки записала активация');
  assert.ok(service.snapshot().journal.some((j) => j.text.includes('integrity.json')));
});

test('ST-3005/15: подписанный ленивый плагин: вид проверяется до выдачи и отдаётся из проверенных байтов, а не с диска', async (t) => {
  const key = generateSigningKey();
  const { service, dir } = await start(t, ['lazy'], (d) => plugin(d, 'lazy', { manifest: { activation: 'lazy' }, key }), { trust: { releaseKeys: [key.publicKey], now: () => NOW } });
  const found = await service.resolveView(page('lazy', 'ui.js'));
  assert.ok(found?.kind === 'file');
  assert.equal(Buffer.from(found.bytes ?? []).toString('utf8'), 'export function mount() {}\n');
  fs.writeFileSync(path.join(dir, 'lazy', 'ui.js'), 'подмена');
  fs.writeFileSync(path.join(dir, 'lazy', 'added.js'), 'подброшено');
  const again = await service.resolveView(page('lazy', 'ui.js'));
  assert.equal(again?.kind === 'file' && Buffer.from(again.bytes ?? []).toString('utf8'), 'export function mount() {}\n');
  assert.equal(await service.resolveView(page('lazy', 'added.js')), undefined, 'файла нет среди проверенных');
  assert.equal(await service.resolveView('cyborg-plugin://solo_other/lazy/ui.js'), undefined, 'чужая группа');
});

test('ST-3005/15: выключенный человеком плагин и плагины, выключенные вместе с ним: вид не отдаётся, мост закрыт; включили - работает снова', async (t) => {
  const { service } = await start(t, ['base', 'face'], (dir) => {
    plugin(dir, 'base', { manifest: { provides: { 'demo.base': '1.0' } } });
    plugin(dir, 'face', { manifest: { requires: { 'demo.base': '^1' } } });
    fs.writeFileSync(path.join(dir, 'base', 'index.mjs'), "export default { activate(ctx) { ctx.contracts.provide('demo.base', '1.0', { say: async () => 'ok' }); } };");
  });
  registerViewChannels({ plugins: service, dragRoot: () => '/' });
  const say = () => call('view:call', 'face', 'demo.base', 1, 'say', []);
  assert.deepEqual(await say(), { value: 'ok' });
  assert.ok(await service.resolveView(page('face')));

  await service.disable('base');
  for (const id of ['base', 'face']) {
    assert.equal(service.uiOf(id), undefined, id);
    assert.equal(await service.resolveView(page(id, 'ui.js')), undefined, id);
    assert.equal((await call('view:state', id, 'main')).error, textOf('electron.channel.notView'), id);
  }
  assert.equal((await say()).error, textOf('electron.channel.notView'));

  await service.enable('base');
  assert.ok(await service.resolveView(page('face')));
  assert.deepEqual(await say(), { value: 'ok' });
});

test('канал окна: кадр, который не главный фрейм окна, получает отказ с кодом, обработчик не зовётся', () => {
  let asked = 0;
  const plugins = { onMicrophone: () => undefined, snapshot: () => ++asked };
  registerWindowChannels({ plugins: plugins as unknown as PluginsService, window: () => undefined });
  const refused = { messageCode: 'electron.channel.windowOnly', message: textOf('electron.channel.windowOnly', { channel: 'plugins:snapshot' }) };
  assert.throws(() => ipc.get('plugins:snapshot')?.({ senderFrame: {}, sender: { mainFrame: {} } }), refused);
  assert.equal(asked, 0);
});

test('ST-3005/8: пересоздаётся только кадр, получавший звук, - и тот, что сменил свой адрес; остальные виды плагина и группы не тронуты', async () => {
  let force: ((pluginId: string, view: string) => void) | undefined;
  const plugins = { onMicrophone: (_end: unknown, f: typeof force) => void (force = f), groupOf: () => 'duo' };
  const moved: string[] = [];
  const iframe = (src: string) => {
    const parentNode = { insertBefore: () => moved.push(`вставлен ${src}`) };
    return { tagName: 'IFRAME', src, parentNode, nextSibling: null, remove: () => moved.push(`убран ${src}`) };
  };
  const at = (path: string) => `cyborg-plugin://duo/${path}`;
  // Атрибут src ставит окно: вид меняет только свой адрес (`frame.url`), а не его.
  const frames = [iframe(at('voice/?view=main')), iframe(at('voice/?view=hosts')), iframe(at('other/?view=main'))];
  const host = { tagName: 'DIV', shadowRoot: { querySelectorAll: () => [frames[0]] } };
  const document = { querySelectorAll: () => [host, frames[1], frames[2]] };
  const reloads: string[] = [];
  const view = (url: string) => ({ url, origin: 'cyborg-plugin://duo', reload: () => reloads.push(url) });
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: { framesInSubtree: [view(at('voice/?view=main')), view(at('voice/?view=hosts')), view(at('other/?view=main'))] },
    executeJavaScript: (script: string) => Promise.resolve(runInNewContext(script, { document, URL }) as unknown),
  });
  registerWindowChannels({ plugins: plugins as unknown as PluginsService, window: () => ({ webContents: contents }) as never });
  force?.('voice', 'main');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(moved, [`убран ${at('voice/?view=main')}`, `вставлен ${at('voice/?view=main')}`]);
  assert.deepEqual(reloads, []);

  // Фрейм в документе окна не найден - перезагружается только кадр, чей адрес называет этот вид.
  document.querySelectorAll = () => [];
  force?.('voice', 'main');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(reloads, [at('voice/?view=main')]);
});
