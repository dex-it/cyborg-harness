import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Remote } from '@cyborg-harness/contracts';
import type { PluginContext, PluginModule } from '../src/plugin.ts';
import { load, type LoadOptions } from '../src/loader.ts';
import { inlineHosts } from '../src/transports.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';
import { parseManifest } from '../src/manifest.ts';
import type { TraceRecord } from '../src/trace-record.ts';
import type { TestSessions } from './fixtures/contracts.ts';
import { renderMessage } from '../src/messages.ts';
import { textBy } from './message-text.ts';

const { text: say, like } = textBy(renderMessage);

const manifest = (id: string, fields: Record<string, unknown> = {}) => ({ id, version: '1.0.0', engines: { cyborg: '^1' }, ...fields });
const PROVIDED = { 'test.sessions': { version: '1.0', bundledOnly: ['send'] } };

/** Поставщик и три потребителя: из поставки, сторонний по `consumes` и сторонний по `optional`. `bundled: false` - ядро без признака поставки. */
async function setup(extra: Partial<LoadOptions> = {}, bundled = true) {
  const contexts = new Map<string, PluginContext>();
  const sent: string[] = [];
  const trace: TraceRecord[] = [];
  const consumer = (id: string): PluginModule => ({ activate: (ctx) => void contexts.set(id, ctx) });
  const modules: Record<string, PluginModule> = {
    owner: { activate: (ctx) => void ctx.contracts.provide('test.sessions', '1.0', { list: async () => ['s1'], send: async (text: string) => (sent.push(text), text) }) },
    friend: consumer('friend'),
    stranger: consumer('stranger'),
    guest: consumer('guest'),
  };
  const kernel = await load({
    apiVersion: PLUGIN_API_VERSION,
    enabled: Object.keys(modules),
    manifests: [
      manifest('owner', { provides: PROVIDED }),
      manifest('friend', { consumes: { 'test.sessions': '^1' } }),
      manifest('stranger', { consumes: { 'test.sessions': '^1' } }),
      manifest('guest', { optional: { 'test.sessions': '^1' } }),
    ],
    spawnHost: inlineHosts(async (entry) => modules[entry]!),
    onTrace: (record) => void trace.push(record),
    ...(bundled && { bundled: ['owner', 'friend'] }),
    ...extra,
  });
  await new Promise((r) => setImmediate(r));
  const sessions = (id: string): Remote<TestSessions> => {
    const ctx = contexts.get(id)!;
    const impl = id === 'guest' ? ctx.contracts.get('test.sessions', 1) : ctx.contracts.all('test.sessions', 1)[0]?.impl;
    assert.ok(impl, `${id} не получил контракт`);
    return impl;
  };
  const denied = () => kernel.journal.filter((e) => e.kind === 'denied').map((e) => `${e.pluginId}:${e.method}:${String(e.reason)}`);
  return { kernel, sessions, sent, trace, denied };
}

const tick = () => new Promise((r) => setTimeout(r, 20));

test('ST-3003/6: член bundledOnly: плагин поставки зовёт, сторонний получает PermissionDenied ещё в своём хосте и запись denied; открытые члены доступны всем', async () => {
  const s = await setup();
  assert.deepEqual(await s.sessions('friend').list(), ['s1']);
  assert.equal(await s.sessions('friend').send('от своего'), 'от своего');
  for (const id of ['stranger', 'guest']) {
    assert.deepEqual(await s.sessions(id).list(), ['s1'], id);
    await assert.rejects(s.sessions(id).send('от чужого'), { code: 'PermissionDenied', message: like('runtime.bundledOnly', { caller: id, contract: 'test.sessions', member: 'send', pluginId: 'owner' }) });
  }
  await tick();
  assert.deepEqual(s.sent, ['от своего']);
  assert.deepEqual(s.denied(), ['stranger:test.sessions.send:bundled-only', 'guest:test.sessions.send:bundled-only']);
  // Отказ внутри хоста: операции вызова send от чужого ядро не видело вовсе.
  const calls = s.trace.filter((r) => JSON.stringify(r).includes('test.sessions@1#send'));
  assert.ok(calls.length > 0 && !calls.some((r) => JSON.stringify(r).includes('stranger') || JSON.stringify(r).includes('guest')), JSON.stringify(calls));
  await s.kernel.unload();
});

test('ST-3003/6: член bundledOnly: вызов от имени стороннего плагина из вида (callAs) отклоняет ядро', async () => {
  const s = await setup();
  // callAs берёт поставщика как ctx.contracts.get, поэтому вызывающий - по optional.
  await assert.rejects(s.kernel.callAs('guest', 'test.sessions', 1, 'send', ['из вида']), { code: 'PermissionDenied' });
  assert.equal(await s.kernel.callAs('guest', 'test.sessions', 1, 'list', []).then(String), 's1');
  assert.deepEqual(s.sent, []);
  assert.deepEqual(s.denied(), ['guest:test.sessions.send:bundled-only']);
  await s.kernel.unload();
});

test('ST-3003/6: без LoadOptions.bundled поставку не от чего отличить: пометка никого не ограничивает', async () => {
  const s = await setup({}, false);
  assert.equal(await s.sessions('stranger').send('тест'), 'тест');
  await s.kernel.unload();
});

test('ST-3003/6: имя в bundledOnly, которое ничего не закрывает (данные или нет такого члена), - предупреждение поставщику', async () => {
  const lines: string[] = [];
  const kernel = await load({
    apiVersion: PLUGIN_API_VERSION,
    enabled: ['owner'],
    manifests: [manifest('owner', { provides: { 'test.files': { version: '1.0', bundledOnly: ['read', 'root', 'wirte'] } } })],
    spawnHost: inlineHosts(async () => ({ activate: (ctx) => void ctx.contracts.provide('test.files', '1.0', { root: '/w', read: (p: string) => p }) })),
    onLog: (pluginId, message, level) => void lines.push(`${pluginId} ${level} ${message}`),
  });
  await new Promise((r) => setTimeout(r, 20));
  const idle = (name: string, why: string) => say('contract.bundledOnlyIdle', { contract: 'test.files', name, contract2: 'test.files', version: '1.0', why });
  assert.deepEqual(lines, [
    `owner warn ${idle('root', say('contract.dataNotFunction'))}`,
    `owner warn ${idle('wirte', say('contract.noSuchMember'))}`,
  ]);
  await kernel.unload();
});

test('ST-3003/6: bundledOnly разбирается как список имён членов', () => {
  const parsed = (bundledOnly: unknown) => parseManifest(manifest('owner', { provides: { 'test.sessions': { version: '1.0', bundledOnly } } }), PLUGIN_API_VERSION);
  const good = parsed(['send']);
  assert.ok(good.ok);
  assert.deepEqual(good.manifest.bundledOnly, { 'test.sessions': ['send'] });
  for (const bad of ['send', [1], ['a b'], ['send', 'send']]) assert.ok(!parsed(bad).ok, JSON.stringify(bad));
});
