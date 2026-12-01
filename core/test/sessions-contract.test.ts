import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import type { SessionInfo, Subscription } from '@cyborg-harness/contracts';
import { load } from '../src/loader.ts';
import type { PluginContext, PluginModule } from '../src/plugin.ts';
import { inlineHosts } from '../src/transports.ts';
import { PLUGIN_API_VERSION } from '../src/api-version.ts';

const manifest = (id: string, fields: Record<string, unknown> = {}) => ({ id, version: '1.0.0', engines: { cyborg: '^1' }, ...fields });
const settle = async () => {
  for (let i = 0; i < 10; i++) await tick();
};

const LOCAL: SessionInfo = { id: 'local-1', title: 'Локальная', cwd: '/work/app' };
const REMOTE: SessionInfo = { id: 'remote-1', title: 'dev1: app', cwd: '/home/dev/app', remote: { resumeId: '7f1c2d3e-0000-4000-8000-000000000001', roots: ['/home/dev/app', '/home/dev/lib'] } };

/** Поставщик `cyborg.sessions` 1.4: список, активная вкладка и подписка на её смену; `choose` имитирует выбор вкладки человеком. */
function provider(version: '1.1' | '1.4'): PluginModule {
  return {
    activate(ctx) {
      const listeners = new Set<(id: string | null) => void>();
      let active: string | null = null;
      ctx.contracts.provide('cyborg.sessions', version, {
        onChange: () => ({ dispose() {} }),
        ...(version === '1.4' && {
          list: () => Promise.resolve([LOCAL, REMOTE]),
          active: () => Promise.resolve(active),
          onActive(listener: (id: string | null) => void) {
            listeners.add(listener);
            return { dispose: () => void listeners.delete(listener) };
          },
        }),
      });
      ctx.commands.register('sessions.choose', (id: unknown) => {
        active = typeof id === 'string' && id !== '' ? id : null;
        for (const l of listeners) l(active);
        return listeners.size;
      });
      return undefined;
    },
  };
}

async function start(version: '1.1' | '1.4') {
  let ctx: PluginContext | undefined;
  const table: Record<string, PluginModule> = {
    sessions: provider(version),
    consumer: { activate: (c) => void (ctx = c) },
  };
  const kernel = await load({
    apiVersion: PLUGIN_API_VERSION,
    enabled: ['sessions', 'consumer'],
    manifests: [manifest('sessions', { provides: { 'cyborg.sessions': version }, commands: { 'sessions.choose': { args: ['string'] } } }), manifest('consumer', { optional: { 'cyborg.sessions': '^1' } })],
    hosts: { s: ['sessions'], c: ['consumer'] },
    spawnHost: inlineHosts((entry) => {
      const mod = table[entry];
      if (!mod) throw new Error(`нет модуля ${entry}`);
      return Promise.resolve(mod);
    }),
    watchdog: { strikes: 1 },
  });
  return { kernel, sessions: ctx!.contracts.get('cyborg.sessions', 1)! };
}

test('ST-2001/11: list отдаёт id, title, cwd и для удалённой сессии remote с resumeId и корнями клонов через границу хоста', async () => {
  const { kernel, sessions } = await start('1.4');
  const list = await sessions.list!();
  assert.deepEqual(list, [LOCAL, REMOTE]);
  assert.equal('remote' in list[0]!, false, 'у локальной сессии remote нет');
  assert.deepEqual(list[1]!.remote?.roots, ['/home/dev/app', '/home/dev/lib'], 'первый корень - рабочий');
  await kernel.unload();
});

test('ST-2001/11: active и onActive: null без вкладок, смена доходит подписчику, dispose снимает слушателя', async () => {
  const { kernel, sessions } = await start('1.4');
  assert.equal(await sessions.active!(), null);
  const seen: (string | null)[] = [];
  const sub: Subscription = await sessions.onActive!((id) => void seen.push(id));
  assert.equal(await kernel.run('sessions.choose', 'remote-1'), 1);
  await settle();
  assert.equal(await sessions.active!(), 'remote-1');
  await kernel.run('sessions.choose', '');
  await settle();
  assert.deepEqual(seen, ['remote-1', null]);
  sub.dispose();
  await settle();
  assert.equal(await kernel.run('sessions.choose', 'local-1'), 0, 'после dispose слушателей нет');
  assert.deepEqual(seen, ['remote-1', null]);
  await kernel.unload();
});

test('ST-2001/11: поставщик 1.1 новых членов не даёт: потребитель видит их отсутствие, onChange работает', async () => {
  const { kernel, sessions } = await start('1.1');
  assert.equal(sessions.list, undefined);
  assert.equal(sessions.active, undefined);
  assert.equal(sessions.onActive, undefined);
  assert.equal(typeof sessions.onChange, 'function');
  await kernel.unload();
});
